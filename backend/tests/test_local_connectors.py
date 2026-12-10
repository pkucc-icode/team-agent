import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

from app import local_connectors
from app.settings import Settings
from test_platform_providers import make_client


def test_catalog_lists_browser_and_registered_mcp_but_not_office(tmp_path):
    app, _, engine = make_client(tmp_path)
    connector = local_connectors.LocalMcpConnector(
        id="catalog", name="资料目录", url="http://127.0.0.1:9009/mcp", tools=["read_item"], tenants=["tenant-a"],
    )
    app.state.config = Settings(local_mcp_connectors=(connector,))
    try:
        with TestClient(app) as client:
            response = client.get("/api/v1/agents/local-connectors")
            assert response.status_code == 200, response.text
            rows = {item["id"]: item for item in response.json()["items"]}
            assert set(rows) == {"local.browser", "local.mcp.catalog"}
            assert rows["local.mcp.catalog"]["tools"] == ["read_item"]
            assert "127.0.0.1" not in response.text
            other = client.get("/api/v1/agents/local-connectors", headers={"x-test-user": "outsider"})
            assert [item["id"] for item in other.json()["items"]] == ["local.browser"]
    finally:
        engine.dispose()


def test_load_and_call_only_registered_mcp_tools(monkeypatch):
    connector = local_connectors.LocalMcpConnector(
        id="catalog", name="资料目录", url="http://127.0.0.1:9009/mcp", tools=["read_item", "missing"],
    )

    class Session:
        async def list_tools(self, **kwargs):
            return SimpleNamespace(tools=[
                SimpleNamespace(name=name, description="read item", input_schema={"type": "object"})
                for name in ("read_item", "remove_item")
            ], next_cursor=None)

        async def call_tool(self, name, args):
            assert name == "read_item" and args == {"key": "A"}
            return SimpleNamespace(is_error=False, content=[SimpleNamespace(type="text", text="项目 A")])

    @asynccontextmanager
    async def session(item):
        assert item == connector
        yield Session()

    monkeypatch.setattr(local_connectors, "mcp_session", session)

    async def check():
        tools = await local_connectors.discover_mcp_tools(connector)
        assert set(tools) == {"mcp_catalog__read_item"}
        tool = tools["mcp_catalog__read_item"]
        assert tool.definition["function"]["parameters"] == {"type": "object"}
        assert (await local_connectors.call_mcp_tool(tool, {"key": "A"}))["text"] == "项目 A"

    asyncio.run(check())


def test_streamable_http_connector_discovers_and_calls_tools(monkeypatch):
    import json
    import httpx2

    connector = local_connectors.LocalMcpConnector(
        id="catalog", name="资料目录", url="http://localhost:9009/mcp", tools=["read_item"],
    )
    methods = []
    real_client = httpx2.AsyncClient

    def respond(request):
        message = json.loads(request.content)
        method = message["method"]
        methods.append(method)
        if "id" not in message:
            return httpx2.Response(202)
        if method == "initialize":
            result = {
                "protocolVersion": message["params"]["protocolVersion"],
                "serverInfo": {"name": "fixture", "version": "1.0"},
                "capabilities": {"tools": {}},
            }
        elif method == "tools/list":
            result = {"tools": [{"name": "read_item", "inputSchema": {"type": "object"}}]}
        else:
            assert method == "tools/call"
            assert message["params"] == {"name": "read_item", "arguments": {"key": "A"}}
            result = {"content": [{"type": "text", "text": "已读取 A"}], "isError": False}
        return httpx2.Response(200, json={"jsonrpc": "2.0", "id": message["id"], "result": result})

    monkeypatch.setattr(local_connectors.httpx2, "AsyncClient",
                        lambda **options: real_client(transport=httpx2.MockTransport(respond), **options))

    async def check():
        tools = await local_connectors.discover_mcp_tools(connector)
        assert (await local_connectors.call_mcp_tool(tools["mcp_catalog__read_item"], {"key": "A"}))["text"] == "已读取 A"

    asyncio.run(check())
    assert "tools/list" in methods and "tools/call" in methods


@pytest.mark.parametrize("browser_data", [False, True], ids=["mcp", "browser-data"])
def test_agent_uses_only_enabled_connector_and_rechecks_binding_before_call(tmp_path, monkeypatch, browser_data):
    import json
    from uuid import uuid4

    import httpx
    from app import chat
    from app.agents_domain.models import AgentRecord
    from app.browser_extension.data import DataConnector, PublishedDataConnector
    from app.identity import Principal

    app, _, engine = make_client(tmp_path)
    app.include_router(chat.router, prefix="/api/v1")
    chat.ChatSession.__table__.create(engine)
    chat.ChatTurn.__table__.create(engine)
    app.state.store = None
    connector = local_connectors.LocalMcpConnector(
        id="catalog", name="资料目录", url="http://localhost:9009/mcp", tools=["read_item"],
    )
    if browser_data:
        connector = DataConnector(id="catalog", name="资料目录", description="查目录",
                                  tool="read_item", parameters=("key",), revision="a" * 64)
        with app.state.db.session() as session, session.begin():
            session.add(PublishedDataConnector(tenant_id="tenant-a", user_id="owner", id=connector.id,
                                               metadata_json=connector.model_dump(mode="json")))
    else:
        app.state.config = Settings(local_mcp_connectors=(connector,))
    monkeypatch.setattr(chat, "principal_for_digest", lambda db, digest: Principal(
        tenant_id="tenant-a", user_id="owner", permissions=frozenset({"agents.read"}),
        role="owner", display_name="Owner", session_id="fixture",
    ))
    calls = []
    completions = []
    tool_name = connector.tool_name if browser_data else "mcp_catalog__read_item"
    tool = local_connectors.McpTool(connector, "read_item", {
        "type": "function", "function": {"name": tool_name, "parameters": {"type": "object"}},
    })
    agent_id = None
    revoke = False
    browser_client = uuid4()
    expected_result = {"data": '{"rows":[{"name":"目录结果"}]}'} if browser_data else {"text": "目录结果"}

    async def discover(item):
        assert not browser_data
        assert item == connector
        return {tool_name: tool}

    async def call(candidate, args):
        assert not browser_data
        calls.append((candidate.name, args))
        return expected_result

    async def execute_browser(database, digest, client_id, session_id, turn_id, command):
        assert browser_data
        assert client_id == browser_client
        assert command.connector == connector.key
        assert command.revision == connector.revision
        calls.append(("read_item", command.arguments))
        return expected_result

    def provider(request):
        body = json.loads(request.content)
        names = {item["function"]["name"] for item in body["tools"]}
        message = body["messages"][-1]
        if message["role"] == "tool":
            completions.append(json.loads(message["content"]))
        choice = {"delta": {"content": "完成"}, "finish_reason": "stop"}
        if message["role"] == "user" and tool_name in names:
            if revoke:
                with app.state.db.session() as db:
                    db.get(AgentRecord, agent_id).capabilities = {"mcp": []}
                    db.commit()
            choice = {"delta": {"tool_calls": [{
                "index": 0, "id": "mcp-1", "type": "function",
                "function": {"name": tool_name, "arguments": '{"key":"A"}'},
            }]}, "finish_reason": "tool_calls"}
        return httpx.Response(200, text=f"data: {json.dumps({'choices': [choice]})}\n\ndata: [DONE]\n\n",
                              headers={"content-type": "text/event-stream"})

    monkeypatch.setattr(chat, "discover_mcp_tools", discover)
    monkeypatch.setattr(chat, "call_mcp_tool", call)
    monkeypatch.setattr(chat, "execute_browser", execute_browser)
    app.state.platform_http = httpx.AsyncClient(transport=httpx.MockTransport(provider))
    try:
        with TestClient(app, headers={"Authorization": "Bearer " + "x" * 43}) as api:
            model = api.post("/api/v1/platform/providers", json={
                "provider": "compatible", "display_name": "Provider", "url": "https://models.example/v1",
                "models": [{"name": "default", "display_name": "Default", "kind": "llm", "enabled_by_default": True}],
            }).json()
            agent = api.post("/api/v1/agents", json={
                "name": "Agent", "status": "published", "model": {"provider_id": model["id"]},
            }).json()
            agent_id = agent["id"]
            session = api.post("/api/v1/conversations", json={"agent_id": agent_id}).json()["id"]
            endpoint = f"/api/v1/conversations/{session}/turns"

            def send():
                body = {"request_id": str(uuid4()), "text": "查目录", "max_steps": 2}
                if browser_data:
                    body["browser_client_id"] = str(browser_client)
                response = api.post(endpoint, json=body)
                assert response.status_code == 200, response.text
                return [json.loads(line) for line in response.iter_lines()]

            assert send()[-1]["type"] == "done" and not calls
            changed = api.put(f"/api/v1/agents/{agent_id}", json={
                "version": agent["version"], "capabilities": {"mcp": [connector.key]},
            })
            assert changed.status_code == 200, changed.text
            events = send()
            assert events[-1]["type"] == "done"
            assert calls == [("read_item", {"key": "A"})]
            assert completions[-1] == expected_result
            assert any(event["type"] == "trace" and event["step"].get("name") == tool_name for event in events)

            revoke = True
            assert send()[-1]["type"] == "done"
            assert len(calls) == 1 and completions[-1]["error"] == "当前智能体已停用此连接器"
    finally:
        engine.dispose()
