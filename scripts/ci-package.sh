#!/usr/bin/env bash
set -euo pipefail

# Pin only the HDL tools. package.mjs uses the current Electron lockfile
# and checks its downloads independently of the toolchain baseline.
baseline=1.2.2
base="https://github.com/SaraFanzee/Verilog-IDE/releases/download/v$baseline/Verilog-IDE-$baseline"
mkdir -p runtime output
(
  cd runtime
  for file in linux-x64.tar.gz win32-x64.zip; do
    curl -fsSL --retry 3 --retry-all-errors "$base-$file" -o "$file"
  done
  sha256sum -c <<'SUMS'
421b29459de23616f3780c2fed76b4a1450a4a4cc16e67f55dfce206b0c4e8d8  linux-x64.tar.gz
2460403f1fd68e95ae24a4939bb959e538fb71e047fb27827fd2b42aeb8eaf4c  win32-x64.zip
SUMS
  tar -xzf linux-x64.tar.gz "Verilog-IDE-$baseline-linux-x64/resources/toolchain"
  unzip -qo win32-x64.zip "Verilog-IDE-$baseline-win32-x64/resources/toolchain/*"
)

version=$(node -p "require('./package.json').version")
name="Verilog-IDE-$version"
for platform in linux win32; do
  node scripts/package.mjs --platform "$platform" \
    --toolchain "runtime/Verilog-IDE-$baseline-$platform-x64/resources/toolchain"
done
export VERILOG_IDE_TOOLCHAIN="$PWD/release/$name-linux-x64/resources/toolchain"
test -x "$VERILOG_IDE_TOOLCHAIN/lib/yosys-abc"
test -f "release/$name-win32-x64/Verilog IDE.exe"
npm test

cp "release/$name-更新日志.md" "output/$name-release-notes.md"
mv "release/$name-win32-x64.zip" "release/$name-linux-x64.tar.gz" output/
cd output
unzip -tq "$name-win32-x64.zip"
tar -tzf "$name-linux-x64.tar.gz" > /dev/null
sha256sum "$name-win32-x64.zip" "$name-linux-x64.tar.gz" "$name-release-notes.md" | tee SHA256SUMS.txt
