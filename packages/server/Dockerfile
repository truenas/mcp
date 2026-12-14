# The standalone server as an image, run with `docker run -i --rm --init`, never -t:
# a TTY would corrupt the JSON-RPC stream on stdout. The build context is the
# two packages as tarballs, made by scripts/docker-context.mjs (RELEASING.md).
FROM node:24-slim

LABEL org.opencontainers.image.source="https://github.com/truenas/mcp" \
      org.opencontainers.image.description="Standalone TrueNAS MCP server, over stdio" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

# The directory the README tells users to mount; --config still overrides it.
ENV TRUENAS_MCP_CONFIG=/config/config.json

WORKDIR /opt/truenas-mcp
# Every dependency is pure JavaScript, so nothing needs a build script or a
# toolchain, and one Dockerfile builds for every platform.
RUN --mount=type=bind,target=/packages \
    npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier \
      /packages/mcp-base.tgz /packages/mcp.tgz \
    && npm cache clean --force

USER node
ENTRYPOINT ["node", "/opt/truenas-mcp/node_modules/@truenas/mcp/dist/cli.js"]
