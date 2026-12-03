FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS bun
FROM rivetdev/sandbox-agent:0.5.7-full@sha256:6a38caff23964adb65b500a3e7c5723b6be291bc846b9d70854a569dc95b5660 AS agents
FROM rivetdev/sandbox-agent:0.5.7@sha256:40e0ce126dc5e3771bf9f294cde14df72b5106790f831703e83455b11d762c8f

USER root
WORKDIR /opt/pi
# The image descriptor pins the bun image entrypoint that every PocketCoder image uses.
COPY --from=bun /usr/local/bin/bun /usr/local/bin/docker-entrypoint.sh /usr/local/bin/
COPY --from=agents /usr/local/bin/node /usr/local/bin/node
COPY --from=agents /home/sandbox/.local/share/sandbox-agent/bin/agent_processes/pi /home/sandbox/.local/share/sandbox-agent/bin/agent_processes/pi
COPY --from=agents /home/sandbox/.local/share/sandbox-agent/bin/agent_processes/pi-acp /home/sandbox/.local/share/sandbox-agent/bin/agent_processes/pi-acp
COPY examples/harnesses/pi/starter/package.json examples/harnesses/pi/starter/bun.lock ./
RUN bun install --production --frozen-lockfile \
  && useradd --uid 10001 --home-dir /home/agent --no-create-home pocketcoder \
  && mkdir -p /home/agent /workspace
COPY deploy/image/dist/index.js /opt/pocketcoder/supervisor.js
# Agents publish generated files with this command.
COPY --chmod=0755 deploy/image/pocketcoder-supervisor /usr/local/bin/pocketcoder-supervisor
COPY deploy/image/write-session-image.ts deploy/image/quiesce.ts /opt/pocketcoder/
RUN bun /opt/pocketcoder/write-session-image.ts rivet

ENV HOME=/home/agent \
    SANDBOX_AGENT_BIN=/usr/local/bin/sandbox-agent \
    SANDBOX_AGENT_LOG_STDOUT=1 \
    XDG_DATA_HOME=/home/sandbox/.local/share \
    PI_ACP_PI_COMMAND=/opt/pi/node_modules/.bin/pi
WORKDIR /
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["/usr/local/bin/bun", "/opt/pocketcoder/supervisor.js", "supervise", "--launch-input", "/run/pocketcoder/input"]
