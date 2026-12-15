// Tier-2b fixture: drives the REAL runServer exported from dist/ — same
// connect-and-serve wiring as the production binary, over this process's
// real stdio — with only the ClientFactory substituted, via the injectable
// seam runServer exposes for tests. Plain .mjs run by node directly: no tsx
// layer between the suite and the artifact under test.
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { clearInterval, setInterval } from 'node:timers';
import { parseArgs } from 'node:util';
import { of, throwError } from 'rxjs';
import { loadConfig, runServer } from '../../dist/index.js';

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    trace: { type: 'string' },
    // The named system fails pool.query, so a fan-out crosses stdio with
    // one healthy and one erroring system in the same result.
    'fail-pool-query': { type: 'string' },
  },
});

const config = loadConfig(values.config);

// The one VM's log, served where core.download says it is, so vm_logs reads
// it through the server's own content reader and a real HTTP GET. Only the
// minted token is honoured: a download that went anywhere else is a 404.
const VM_LOG = 'boot started\nkernel loaded\nvm ready\n';
const VM_LOG_PATH = '/var/log/libvirt/qemu/1_web.log';
const DOWNLOAD = '/_download/1?auth_token=fixture-token';
const downloads = createServer((request, response) => {
  if (request.url === DOWNLOAD) {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(VM_LOG);
  } else {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve) => downloads.listen(0, '127.0.0.1', resolve));
// Unreferenced: the MCP session, not this listener, decides when the process ends.
downloads.unref();
const downloadHost = `127.0.0.1:${downloads.address().port}`;

// Answers the calls the default catalog's tools make; anything else is a
// fixture bug and fails loudly. Per-system: responses are keyed by the
// system's name — divergent behaviour is the point, since identical
// fakes would prove only that the fan-out loop runs twice, not that each
// system's own client answered.
function fakeClient(name) {
  // Holds the process open until close(), as a real client's socket does.
  const socket = setInterval(() => {}, 60_000);
  return {
    api: {
      // Plain verbs. The query verbs are NOT here — since api-client 2.0.0 the
      // tools reach those through the query helpers below, which return the
      // list directly instead of the union `call` yields.
      call(method, params) {
        switch (method) {
          case 'system.info':
            return of({ hostname: name, version: '25.10.0' });
          case 'system.version_short':
            return of('25.10.0');
          case 'pool.snapshot.create': {
            // params is the ApiCallParams tuple: [{ dataset, name, recursive }].
            const [snapshot] = params ?? [];
            return of({ name: `${snapshot?.dataset}@${snapshot?.name}` });
          }
          case 'filesystem.getacl': {
            // The trivial POSIX ACL share_access reads for the export below.
            const [path] = params ?? [];
            return of({
              path,
              acltype: 'POSIX1E',
              trivial: true,
              user: 'root',
              group: 'wheel',
              uid: 0,
              gid: 0,
              acl: [],
            });
          }
          // What vm_logs asks for: where the log is, its size, and a download URL.
          case 'vm.log_file_path':
            return of(VM_LOG_PATH);
          case 'filesystem.stat':
            return of({ type: 'FILE', size: Buffer.byteLength(VM_LOG) });
          case 'core.download':
            return of([1, DOWNLOAD]);
          default:
            throw new Error(`fixture: unexpected api call "${method}" on ${name}`);
        }
      },
      // api.query(method, filters?, options?) — always resolves to a list.
      query(method) {
        switch (method) {
          case 'pool.query':
            if (values['fail-pool-query'] === name) {
              // Through the observable, like a real API error, and carrying
              // errname/errno so the suite can assert they survive stdio.
              return throwError(() =>
                Object.assign(new Error(`fixture: pool.query configured to fail on ${name}`), {
                  errname: 'EFAULT',
                  errno: 14,
                }),
              );
            }
            return of([
              { name: 'tank', status: 'ONLINE', healthy: true, size: 100, allocated: 40, free: 60 },
            ]);
          case 'pool.dataset.query':
            return of([
              { id: 'tank/data', pool: 'tank', type: 'FILESYSTEM', mountpoint: '/mnt/tank/data' },
            ]);
          // One NFS export and no SMB shares: share_access is the smallest
          // catalog tool that carries result guidance, and an NFS export keeps
          // it to the two share lists plus the filesystem ACL above.
          case 'sharing.smb.query':
            return of([]);
          case 'sharing.nfs.query':
            return of([
              {
                id: 1,
                path: '/mnt/tank/data',
                enabled: true,
                ro: false,
                comment: '',
                hosts: [],
                networks: [],
                mapall_user: '',
                mapall_group: '',
                maproot_user: '',
                maproot_group: '',
              },
            ]);
          case 'vm.query':
            return of([{ id: 1, name: 'web', status: { state: 'RUNNING' } }]);
          default:
            throw new Error(`fixture: unexpected api query "${method}" on ${name}`);
        }
      },
    },
    // The host the server's content reader resolves download URLs against.
    connection: { protocol: 'http:', hostname$: of(downloadHost) },
    close() {
      clearInterval(socket);
    },
  };
}

await runServer(config, {
  configPath: values.config,
  ...(values.trace !== undefined ? { tracePath: values.trace } : {}),
  clientFactory: (spec) => Promise.resolve(fakeClient(spec.name)),
});
