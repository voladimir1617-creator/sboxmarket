#!/bin/sh
# start-archive.sh APP_DIR
#
# Makes APP_DIR/app.jsa, a class archive (AppCDS) for APP_DIR/skinbox.jar. With
# it the JVM maps some 20,000 classes that are already parsed and checked,
# instead of reading them from 120 jars: a third less work to start, which on
# the free host's small share of a processor is what a visitor waits for.
#
# The Dockerfile runs this in the runtime image, because an archive only fits
# the very JVM and the very jar files it was made with. If one does not fit,
# or is missing, the JVM starts without it.
#
# It starts the site on an in-memory database with the demo stock, asks for the
# front page and the first reads, and stops it: the classes in use by then are
# the archive. No outside host is contacted and nothing else is left behind.
set -eu

APP=$(cd "$1" && pwd)
JAR=$APP/skinbox.jar
JSA=$APP/app.jsa
PORT=${START_ARCHIVE_PORT:-18082}
WORK=$(mktemp -d)
PID=
trap '[ -z "$PID" ] || kill -9 "$PID" 2>/dev/null || true; rm -rf "$WORK"' EXIT

get() { wget -q -T 20 -O "$2" "http://127.0.0.1:$PORT$1" 2>/dev/null; }

rm -f "$JSA"
# The demo profile, as on the free host, on H2 in place of Postgres: Hibernate
# makes the tables there, since the migrations are written for Postgres.
( cd "$WORK" && exec env -u _JAVA_OPTIONS \
    JAVA_TOOL_OPTIONS="-XX:+UseSerialGC -XX:TieredStopAtLevel=1 -Xmx400m -Djava.io.tmpdir=$WORK" \
    LOG_FILE="$WORK/app.log" \
    java -XX:ArchiveClassesAtExit="$JSA" -Xlog:cds=off -Xlog:cds+dynamic=off -jar "$JAR" \
    --spring.profiles.active=demo --server.address=127.0.0.1 --server.port="$PORT" \
    --spring.datasource.url="jdbc:h2:mem:archive;DB_CLOSE_DELAY=-1;MODE=PostgreSQL" \
    --spring.datasource.driver-class-name=org.h2.Driver \
    --spring.datasource.username=sa --spring.datasource.password= \
    --spring.flyway.enabled=false --spring.jpa.hibernate.ddl-auto=create \
    --app.public-url=http://localhost:"$PORT" --app.unsubscribe.secret=only-for-making-the-archive-0000 \
    --app.steam-price-sync.enabled=false ) > "$WORK/out.log" 2>&1 &
PID=$!

tries=0
until get / "$WORK/index.html"; do
    tries=$((tries + 1))
    if [ "$tries" -ge 300 ] || ! kill -0 "$PID" 2>/dev/null; then
        echo "start-archive: the site did not start" >&2; tail -40 "$WORK/out.log" >&2; exit 1
    fi
    sleep 1
done
for path in /api/health /api/ready '/api/listings?limit=8&showcase=true' '/api/listings?limit=100'; do
    get "$path" /dev/null || { echo "start-archive: $path did not answer" >&2; exit 1; }
done

kill "$PID"
wait "$PID" || true      # 143, stopped by the signal
PID=
if [ ! -s "$JSA" ]; then
    echo "start-archive: the JVM wrote no archive" >&2; tail -40 "$WORK/out.log" >&2; exit 1
fi
chmod 644 "$JSA"
# A missing or old archive is ignored, but one cut short crashes the JVM.
java -XX:SharedArchiveFile="$JSA" -version >/dev/null 2>&1 \
    || { rm -f "$JSA"; echo "start-archive: the archive is damaged, removed" >&2; exit 1; }
echo "start-archive: $(($(wc -c < "$JSA") / 1048576)) MB in $JSA"
