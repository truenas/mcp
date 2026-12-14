import { defineConfig } from 'vitest/config';

// The Docker image (tests/docker/), named in TRUENAS_MCP_IMAGE; built from
// packages/server/Dockerfile (RELEASING.md). Kept out of the other configs:
// it needs Docker and a built image, and is asserted behaviourally, so it
// carries no coverage block.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/docker/*.spec.ts'],
  },
});
