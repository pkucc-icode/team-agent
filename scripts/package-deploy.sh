#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
compose=(docker compose --project-directory deploy --env-file deploy/.env -f deploy/compose.yaml)
images=$("${compose[@]}" config --images | sort -u)
tag=$(sed -n 's/^team-agent-api://p' <<< "$images")
test -n "$tag"

if [[ "${1:-}" != --skip-build ]]; then
    docker build --platform linux/amd64 -t "team-agent-api:$tag" -f backend/Dockerfile .
    docker build --platform linux/amd64 -t "team-agent-web:$tag" frontend
fi

docker tag "${POSTGRES_SOURCE_IMAGE:-postgres:16-alpine}" "team-agent-postgres:$tag"
docker tag "${MINIO_SOURCE_IMAGE:-agent-dev-minio:local}" "team-agent-minio:$tag"
mapfile -t image_list <<< "$images"
for image in "${image_list[@]}"; do
    [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image") == linux/amd64 ]]
done

mkdir -p deploy/images
cd deploy/images
archive="team-agent-images-$tag.tar.gz"
temporary=$(mktemp -d .package.XXXXXX)
trap 'rm -f -- "$temporary/$archive" "$temporary/SHA256SUMS"; rmdir -- "$temporary"' EXIT

docker image save "${image_list[@]}" | gzip -1 > "$temporary/$archive"
(cd "$temporary" && sha256sum "$archive" > SHA256SUMS)
mv -- "$temporary/$archive" "$temporary/SHA256SUMS" .
