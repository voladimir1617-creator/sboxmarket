# Multi-stage build:
#   1) builder — compiles the fat JAR with Gradle + JDK 17
#   2) runtime — runs it on a hardened JRE base image as a non-root user
#
# The runtime image is eclipse-temurin:17-jre-jammy plus the app (~90 MB) and its
# class archive (~120 MB, for a faster start). It contains nothing the app doesn't need at runtime — no Gradle, no build deps.

# ── Stage 1: build ─────────────────────────────────────────────────────────
FROM eclipse-temurin:17-jdk-jammy AS builder
WORKDIR /work
COPY gradlew .
COPY gradle gradle
COPY settings.gradle build.gradle ./
# Warm the Gradle cache before pulling in all sources so any future rebuild
# with unchanged dependencies skips straight to compile.
RUN chmod +x gradlew && ./gradlew --no-daemon dependencies > /dev/null 2>&1 || true
COPY src src
RUN ./gradlew --no-daemon bootJar -x test
# Unpacked: a small skinbox.jar beside lib/. The JVM reads plain jars faster
# than jars inside a jar, and a class archive (below) works only with them.
RUN cp build/libs/sboxmarket-*.jar skinbox.jar \
 && java -Djarmode=tools -jar skinbox.jar extract --destination /work/app

# ── Stage 2: runtime ───────────────────────────────────────────────────────
FROM eclipse-temurin:17-jre-jammy

# OCI labels — show up in `docker inspect` and any registry UI.
LABEL org.opencontainers.image.title="SkinBox Marketplace" \
      org.opencontainers.image.description="s&box skin marketplace — Spring Boot + Groovy + React CDN" \
      org.opencontainers.image.licenses="Proprietary" \
      org.opencontainers.image.source="https://github.com/your-org/sboxmarket"

RUN useradd --system --uid 1001 --gid 0 --no-create-home skinbox \
 && mkdir -p /opt/skinbox /var/log/skinbox /opt/skinbox/data \
 && chown -R 1001:0 /opt/skinbox /var/log/skinbox

USER 1001:0
WORKDIR /opt/skinbox

# The app's own jar and its libraries, under a stable name so nothing here has
# to know about the 1.0.0 version suffix.
COPY --from=builder --chown=1001:0 /work/app/ /opt/skinbox/
COPY deploy/start-archive.sh /tmp/start-archive.sh

# The class archive that makes a start about a third shorter. Made in this
# image, by this JVM: it fits no other. Without it the site still starts, only
# slower, so a failure here is printed and does not stop a deploy.
RUN sh /tmp/start-archive.sh /opt/skinbox \
 || echo "WARNING: no class archive in this image; it will start slower"

# 8082, matching application.yml's `server.port: ${SERVER_PORT:8082}`. This
# said 8080 while the app has always bound 8082, so the HEALTHCHECK below
# probed a port nothing was listening on and the container could never become
# healthy.
EXPOSE 8082

# Prod defaults — override on every deploy via --env / env_file / k8s secrets:
# The arena cap (as in render.yaml) keeps the C allocator from holding on to
# memory per request thread: roughly a tenth less in use with 50 visitors at once.
ENV SPRING_PROFILES_ACTIVE=prod \
    MALLOC_ARENA_MAX=2 \
    JAVA_TOOL_OPTIONS="-XX:+UseG1GC -XX:MaxRAMPercentage=75.0 -Djava.security.egd=file:/dev/./urandom" \
    LOG_FILE=/var/log/skinbox/skinbox.log

# HEALTHCHECK hits the app-controlled /api/health endpoint (actuator is
# disabled in prod to avoid leaking framework version to scanners).
# start-period covers the ~10s JVM + Spring Boot warmup so the container
# isn't flagged unhealthy during its first boot cycle.
#
# $PORT is what PaaS hosts (Render) hand the demo profile; the
# ${SERVER_PORT:-8082} fallback MUST track application.yml's
# `server.port: ${SERVER_PORT:8082}`. It said 8080 while the app bound 8082, so
# wget got connection-refused on every probe and the container sat `unhealthy`
# forever — and because `depends_on: condition: service_healthy` is how other
# services gate on this one, an unpassable healthcheck is not cosmetic.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD \
  wget -qO- "http://127.0.0.1:${PORT:-${SERVER_PORT:-8082}}/api/health" | grep -q '"UP"' || exit 1

# The archive is named here and not in JAVA_TOOL_OPTIONS, which hosts replace
# (render.yaml does). The jar path must stay the one it was made with.
ENTRYPOINT ["java", "-XX:SharedArchiveFile=/opt/skinbox/app.jsa", "-jar", "/opt/skinbox/skinbox.jar"]
