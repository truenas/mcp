/**
 * Install forms shaped as the TrueNAS apps catalog writes them
 * (`questions.yaml`), trimmed to the fields the specs read. `jellyfinForm` is
 * the Jellyfin form's storage, network, run-as and resource questions.
 */

const hostPathConfig = {
  variable: 'host_path_config',
  label: 'Host Path Configuration',
  schema: {
    type: 'dict',
    show_if: [['type', '=', 'host_path']],
    attrs: [
      { variable: 'acl_enable', label: 'Enable ACL', schema: { type: 'boolean', default: false } },
      {
        variable: 'acl',
        label: 'ACL Configuration',
        schema: { type: 'dict', show_if: [['acl_enable', '=', true]], attrs: [], $ref: ['normalize/acl'] },
      },
      {
        variable: 'path',
        label: 'Host Path',
        schema: { type: 'hostpath', required: true, show_if: [['acl_enable', '=', false]] },
      },
    ],
  },
};

const ixVolumeConfig = (dataset: string): Record<string, unknown> => ({
  variable: 'ix_volume_config',
  label: 'ix Volume Configuration',
  schema: {
    type: 'dict',
    show_if: [['type', '=', 'ix_volume']],
    attrs: [
      { variable: 'acl_enable', label: 'Enable ACL', schema: { type: 'boolean', default: false } },
      {
        variable: 'dataset_name',
        label: 'Dataset Name',
        schema: { type: 'string', required: true, hidden: true, default: dataset },
      },
    ],
  },
});

const ownStorage = (variable: string, label: string, type = 'ix_volume'): Record<string, unknown> => ({
  variable,
  label,
  schema: {
    type: 'dict',
    attrs: [
      {
        variable: 'type',
        label: 'Type',
        schema: {
          type: 'string',
          required: true,
          default: type,
          enum: [
            { value: 'host_path', description: 'Host Path' },
            { value: 'ix_volume', description: 'ix Volume' },
            { value: 'temporary', description: 'Temporary' },
          ],
        },
      },
      ixVolumeConfig(variable),
      hostPathConfig,
    ],
  },
});

const cifsConfig = {
  variable: 'cifs_config',
  label: 'SMB Configuration',
  schema: {
    type: 'dict',
    show_if: [['type', '=', 'cifs']],
    attrs: [
      { variable: 'server', label: 'Server', schema: { type: 'string', required: true } },
      { variable: 'password', label: 'Password', schema: { type: 'string', required: true, private: true } },
    ],
  },
};

export const additionalStorage = {
  variable: 'additional_storage',
  label: 'Additional Storage',
  schema: {
    type: 'list',
    default: [],
    items: [
      {
        variable: 'storageEntry',
        label: 'Storage Entry',
        schema: {
          type: 'dict',
          attrs: [
            {
              variable: 'type',
              label: 'Type',
              schema: {
                type: 'string',
                required: true,
                default: 'ix_volume',
                enum: [
                  { value: 'host_path', description: 'Host Path' },
                  { value: 'ix_volume', description: 'ix Volume' },
                  { value: 'cifs', description: 'SMB Share' },
                ],
              },
            },
            { variable: 'read_only', label: 'Read Only', schema: { type: 'boolean', default: false } },
            { variable: 'mount_path', label: 'Mount Path', schema: { type: 'path', required: true } },
            hostPathConfig,
            ixVolumeConfig('storage_entry'),
            cifsConfig,
          ],
        },
      },
    ],
  },
};

export const storageQuestion = (extra: unknown[] = [additionalStorage]): Record<string, unknown> => ({
  variable: 'storage',
  label: '',
  group: 'Storage Configuration',
  schema: {
    type: 'dict',
    attrs: [
      ownStorage('config', 'Jellyfin Config Storage'),
      ownStorage('cache', 'Jellyfin Cache Storage'),
      ownStorage('transcodes', 'Jellyfin Transcode Storage', 'temporary'),
      ...extra,
    ],
  },
});

export const networkQuestion = {
  variable: 'network',
  label: '',
  schema: {
    type: 'dict',
    attrs: [
      { variable: 'host_network', label: 'Host Network', schema: { type: 'boolean', default: false } },
      {
        variable: 'web_port',
        label: 'WebUI Port',
        schema: {
          type: 'dict',
          show_if: [['host_network', '=', false]],
          attrs: [
            { variable: 'bind_mode', label: 'Port Bind Mode', schema: { type: 'string', default: 'published' } },
            {
              variable: 'port_number',
              label: 'Port Number',
              schema: { type: 'int', default: 30013, required: true, show_if: [['bind_mode', '=', 'published']] },
            },
          ],
        },
      },
    ],
  },
};

export const runAsQuestion = {
  variable: 'run_as',
  label: '',
  schema: {
    type: 'dict',
    attrs: [
      { variable: 'user', label: 'User ID', schema: { type: 'int', default: 568, required: true } },
      { variable: 'group', label: 'Group ID', schema: { type: 'int', default: 568, required: true } },
    ],
  },
};

export const resourcesQuestion = {
  variable: 'resources',
  label: '',
  schema: {
    type: 'dict',
    attrs: [
      {
        variable: 'limits',
        label: 'Limits',
        schema: {
          type: 'dict',
          attrs: [
            { variable: 'cpus', label: 'CPUs', description: 'CPUs limit.', schema: { type: 'int', default: 2, required: true } },
            {
              variable: 'memory',
              label: 'Memory (in MB)',
              description: 'Memory limit.',
              schema: { type: 'int', default: 4096, required: true },
            },
          ],
        },
      },
    ],
  },
};

export const jellyfinForm = (): unknown[] => [runAsQuestion, networkQuestion, storageQuestion(), resourcesQuestion];

/** A top-level dict question named `variable` holding `attrs`. */
export const group = (variable: string, label: string, attrs: unknown[]): Record<string, unknown> => ({
  variable,
  label,
  schema: { type: 'dict', attrs },
});
