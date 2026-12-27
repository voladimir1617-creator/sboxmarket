#!/bin/bash
# Tests for start-archive.sh: test-start-archive.sh FAT_JAR
#
# A class archive that does not fit is dropped by the JVM almost without a word:
# the site works and only the start is slow again. So this makes one the way the
# Dockerfile does and looks at where the classes really come from. CI runs it on
# Java 17, the version in the Dockerfile.
set -u
FAT=$(realpath "${1:?the fat jar}")
HERE=$(cd "$(dirname "$0")" && pwd)
export START_ARCHIVE_PORT=${START_ARCHIVE_PORT:-18082}
BOX=$(mktemp -d); trap 'rm -rf "$BOX"' EXIT
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL - $1"; }

cp "$FAT" "$BOX/skinbox.jar"
java -Djarmode=tools -jar "$BOX/skinbox.jar" extract --destination "$BOX/app" || exit 1
sh "$HERE/start-archive.sh" "$BOX/app" && [ -s "$BOX/app/app.jsa" ] && ok "makes the archive" || bad "makes the archive"
[ "$(ls "$BOX/app" | tr '\n' ' ')" = "app.jsa lib skinbox.jar " ] && ok "leaves nothing else behind" || bad "left: $(ls "$BOX/app")"

# The Dockerfile's own start command, with each host's flags. PROFILE demo plus
# an opt-in the demo refuses: it must still stop, with the archive in use.
start() {
  ( cd "$BOX" && env JAVA_TOOL_OPTIONS="$1" SPRING_PROFILES_ACTIVE=demo SBOX_DEV_LOGIN_ENABLED=true \
      java -XX:SharedArchiveFile="$BOX/app/app.jsa" -Xlog:class+load:file="$BOX/load.txt" -jar "$BOX/app/skinbox.jar" \
      --server.port="$START_ARCHIVE_PORT" --spring.datasource.url="jdbc:h2:mem:t;MODE=PostgreSQL" \
      --spring.datasource.driver-class-name=org.h2.Driver --spring.datasource.username=sa --spring.datasource.password= \
      --spring.flyway.enabled=false --spring.jpa.hibernate.ddl-auto=create \
      --app.steam-price-sync.enabled=false ) > "$BOX/out.txt" 2>&1
}
RENDER=$(sed -n '/key: JAVA_TOOL_OPTIONS/,/- key:/p' "$HERE/../render.yaml" | grep -E '^ +-X' | tr -s ' \n' ' ')
IMAGE=$(sed -n 's/.*JAVA_TOOL_OPTIONS="\(.*\)".*/\1/p' "$HERE/../Dockerfile")
[ -n "$RENDER" ] && [ -n "$IMAGE" ] || bad "found the start flags in render.yaml and the Dockerfile"
for flags in "$RENDER" "$IMAGE"; do
  start "$flags"; code=$?
  shared=$(grep -c 'shared objects file' "$BOX/load.txt"); all=$(grep -c 'source:' "$BOX/load.txt")
  app=$(grep -c 'com.sboxmarket.*shared objects file' "$BOX/load.txt")
  [ "$app" -gt 100 ] && [ $((shared * 100)) -gt $((all * 70)) ] \
    && ok "$shared of $all classes come from the archive ($flags)" || bad "only $shared of $all classes ($app of ours) from the archive ($flags)"
  [ "$code" -ne 0 ] && grep -q 'Public demo refused to start' "$BOX/out.txt" \
    && ok "a wrong setting still stops the start" || { bad "a wrong setting did not stop the start (exit $code)"; tail -20 "$BOX/out.txt"; }
done

echo "$PASS ok, $FAIL failed"
[ "$FAIL" -eq 0 ]
