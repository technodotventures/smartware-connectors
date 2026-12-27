export interface McpProviderDef {
  /** Must match the integration id. */
  id: string;
  /** Docker repository without tag or digest. */
  image: string;
  /** Content digest. Custom providers without a pin use the latest tag. */
  digest?: string;
  /** Docker platform for single-architecture images. */
  platform?: string;
  containerPort: number;
  mcpPath: string;
}

const digests = {
  'google-drive': 'cb74cecbe98204ceebf8627fa700c9fd83cb0694301445b5d7e8588786f2fd1c',
  'google-calendar': 'c5a79de2fc726b48d214d9c8f5447f3f7e3f9b0bb90e37a8896e3f43c0b2630d',
  gmail: 'a0f85aa3b92403bb02a8d9371c4fcb4d0e26af84749c155be644d60eb1503286',
  github: 'be43b71e36431853ab480c81da4686b9781e24ba8c61caffae293e7f23bdc0c1',
  slack: '3746abc89bd9b18afaca8bbaad62b8afe9e8230a3487e5b97f2bda4479d9d6d2',
  notion: '39a0d964510677d87c82db440c5e19dd67ec45ff1e52e1614b7b53e14b042bca',
  linear: 'd6e45b297b9d4f1d8d8bd3dd1bfa24cd23c001a8a96fa7dc251fccea960a5cb9',
};

const providers = new Map<string, McpProviderDef>();
for (const [id, digest] of Object.entries(digests)) {
  registerMcpProvider({
    id, image: `ghcr.io/klavis-ai/${id}-mcp-server`, digest: `sha256:${digest}`,
    platform: 'linux/amd64', containerPort: 5000, mcpPath: '/mcp/',
  });
}

export function imageRef(provider: McpProviderDef): string {
  return provider.digest ? `${provider.image}@${provider.digest}` : `${provider.image}:latest`;
}

export function listMcpProviders(): McpProviderDef[] {
  return Array.from(providers.values());
}

export function getMcpProvider(id: string): McpProviderDef | undefined {
  return providers.get(id);
}

function validRepository(image: string): boolean {
  // Only a leading registry host may contain a port. Tags and digests are supplied separately.
  const path = image.replace(/^[a-z0-9]+(?:(?:\.|-+)[a-z0-9]+)*:\d+\//, '');
  return path.split('/').every(part => /^[a-z0-9]+(?:(?:\.|_{1,2}|-+)[a-z0-9]+)*$/.test(part));
}

export function validateProvider(def: McpProviderDef): void {
  if (typeof def.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(def.id)) throw new Error('Invalid MCP provider id');
  if (typeof def.image !== 'string' || !validRepository(def.image)) {
    throw new Error('Expected a Docker image repository without a tag or digest');
  }
  if (def.platform !== undefined && (typeof def.platform !== 'string' || !/^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9.]+)?$/.test(def.platform))) {
    throw new Error('Invalid Docker platform');
  }
  if (def.digest !== undefined && (typeof def.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(def.digest))) {
    throw new Error('Invalid image digest');
  }
  if (!Number.isInteger(def.containerPort) || def.containerPort < 1 || def.containerPort > 65535) {
    throw new Error('Invalid MCP container port');
  }
  if (typeof def.mcpPath !== 'string' || !/^\/(?!\/)[^?#\\\s\p{Cc}]*$/u.test(def.mcpPath)) {
    throw new Error('Invalid MCP path');
  }
}

export function registerMcpProvider(def: McpProviderDef): void {
  const provider = Object.freeze({ ...def });
  validateProvider(provider);
  providers.set(provider.id, provider);
}
