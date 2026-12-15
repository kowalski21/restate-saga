#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
target=e2e/consumer
mkdir -p "$target/examples"
archive=$(npm pack --silent --pack-destination "$target")
digest=$(node -e 'console.log(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$target/$archive")
mv "$target/$archive" "$target/saga-$digest.tgz"
archive=saga-$digest.tgz
node --input-type=module - "$archive" <<'JS'
import fs from "node:fs";
const lock = JSON.parse(fs.readFileSync("package-lock.json"));
const dependencies = {};
for (const name of ["@restatedev/restate-sdk", "@restatedev/restate-sdk-gen", "awilix"]) {
  dependencies[name] = lock.packages["node_modules/" + name].version;
}
dependencies["@kowalski21/restate-saga"] = "file:./" + process.argv[2];
fs.writeFileSync("e2e/consumer/package.json", JSON.stringify({ private: true, type: "module", dependencies }));
JS
# Reinstall the current tarball even if the development package version hasn't changed.
npm install --prefix "$target" --ignore-scripts --no-fund --no-audit --package-lock=false
diff -r dist "$target/node_modules/@kowalski21/restate-saga/dist"
for source in examples/*.ts; do
  sed 's|from "../src/index.js"|from "@kowalski21/restate-saga"|g' "$source" > "$target/$source"
done
cp e2e/serve.mjs "$target/"
node_modules/.bin/tsc --target ES2022 --module NodeNext --strict --skipLibCheck --outDir "$target/dist" "$target"/examples/*.ts
docker compose -f e2e/compose.yaml up -d restate
docker compose -f e2e/compose.yaml up -d --no-deps --force-recreate --timeout 3 \
  checkout registration composed wallet booking errors container directus scoped inventory
node e2e/register.mjs
