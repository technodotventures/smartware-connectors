import { credential, httpEndpoint, oauthCredentials, tokenExpiry, validateIntegrationId, validateProviderEndpoint } from './config.js';

export type AuthType = 'oauth' | 'api_key' | 'local' | 'builtin';
export type IntegrationAvailability = 'ready' | 'config_only' | 'coming_soon';

export interface IntegrationField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
}

export interface IntegrationOAuth {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  /** Extra params for the authorize URL (e.g. `access_type: 'offline'`) */
  extraParams?: Record<string, string>;
  /** Use the OAuth PKCE extension for providers that require a code verifier. */
  pkce?: boolean;
  /** Encoding expected by the provider's token endpoint. Defaults to form. */
  tokenRequestFormat?: 'form' | 'json';
  /** How OAuth client credentials are sent to the token endpoint. Defaults to body. */
  tokenClientAuth?: 'body' | 'basic';
}

export interface IntegrationDef {
  id: string;
  name: string;
  authType: AuthType;
  availability: IntegrationAvailability;
  testingNote?: string;
  /** User-facing products grouped behind this integration family. */
  products?: string[];
  fields?: IntegrationField[];
  oauth?: IntegrationOAuth;
  /** Validation URL to test the connection */
  testUrl?: string | ((config: Record<string, string>) => string | undefined);
  /** HTTP method used by the validation request. Defaults to GET. */
  testMethod?: 'GET' | 'POST';
  /** Test endpoint headers builder */
  testHeaders?: (config: Record<string, string>) => Record<string, string>;
  /** Optional validation request body builder. */
  testBody?: (config: Record<string, string>) => string;
}

function authHeaders(
  key: 'access_token' | 'api_key',
  scheme = 'Bearer ',
  headers: Record<string, string> = {},
): NonNullable<IntegrationDef['testHeaders']> {
  return config => {
    const token = config[key]?.trim();
    if (!token) throw new Error(`Missing ${key} for connection test`);
    return { Authorization: scheme + token, ...headers };
  };
}

function googleOAuth(scope: string): IntegrationOAuth {
  return {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: [`https://www.googleapis.com/auth/${scope}`],
    extraParams: { access_type: 'offline', prompt: 'consent' },
  };
}

function instanceBase(value: string): string {
  const url = httpEndpoint(value);
  if (url?.protocol !== 'https:' || url.href.includes('?')) {
    throw new Error('Expected an HTTPS instance URL without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

function clientFields(provider: string): IntegrationField[] {
  return [
    { key: 'client_id', label: 'Client ID', placeholder: `${provider} client ID` },
    { key: 'client_secret', label: 'Client secret', placeholder: `${provider} client secret`, secret: true },
  ];
}

function apiKeyFields(label: string, placeholder: string): IntegrationField[] {
  return [{ key: 'api_key', label, placeholder, secret: true }];
}

const defaults: Omit<IntegrationDef, 'availability'>[] = [
  {
    id: 'coffee', name: 'Coffee', authType: 'builtin',
    testingNote: 'Pair with Coffee to capture meetings, sync notes, and generate briefs.',
  },

  {
    id: 'local-folders', name: 'Import documents', authType: 'local',
    testingNote: 'Import files, local folders, Obsidian vaults, and extracted Notion exports.',
    products: ['Files', 'Obsidian', 'Notion', 'Evernote', 'Apple Notes', 'ChatGPT', 'Claude'],
  },

  {
    id: 'google-drive', name: 'Google Drive', authType: 'oauth',
    testingNote: 'Choose files and folders to import with Google Picker.',
    oauth: googleOAuth('drive.file'),
    testUrl: 'https://www.googleapis.com/drive/v3/about?fields=user(me)',
    testHeaders: authHeaders('access_token'),
    fields: [
      ...clientFields('Google OAuth'),
      { key: 'picker_api_key', label: 'Picker API key', placeholder: 'Google Cloud API key' },
      { key: 'picker_app_id', label: 'Picker app ID', placeholder: 'Google Cloud project number' },
    ],
  },
  {
    id: 'google-calendar', name: 'Google Calendar', authType: 'oauth',
    testingNote: 'Import events, meeting details, and scheduling data.',
    oauth: googleOAuth('calendar.readonly'),
    fields: clientFields('Google OAuth'),
    testUrl: 'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1&fields=kind',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'gmail', name: 'Gmail', authType: 'oauth',
    testingNote: 'Import Gmail messages and conversation threads.',
    oauth: googleOAuth('gmail.readonly'),
    fields: clientFields('Google OAuth'),
    testUrl: 'https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=messagesTotal',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'github', name: 'GitHub', authType: 'oauth',
    testingNote: 'Sync repositories, issues, pull requests, and release notes.',
    oauth: {
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scopes: ['repo', 'read:org'],
    },
    fields: clientFields('GitHub OAuth App'),
    testUrl: 'https://api.github.com/user',
    testHeaders: authHeaders('access_token', 'Bearer ', { Accept: 'application/vnd.github+json' }),
  },
  {
    id: 'slack', name: 'Slack', authType: 'oauth',
    testingNote: 'Sync conversations from public channels.',
    oauth: {
      authorizeUrl: 'https://slack.com/oauth/v2/authorize',
      tokenUrl: 'https://slack.com/api/oauth.v2.access',
      scopes: ['channels:read', 'channels:history', 'users:read'],
      tokenClientAuth: 'basic',
    },
    fields: clientFields('Slack App'),
  },
  {
    id: 'notion', name: 'Notion', authType: 'oauth',
    testingNote: 'Import shared pages, databases, and workspace notes.',
    oauth: {
      authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
      tokenUrl: 'https://api.notion.com/v1/oauth/token',
      scopes: [],
      extraParams: { owner: 'user' },
      tokenRequestFormat: 'json',
      tokenClientAuth: 'basic',
    },
    fields: clientFields('Notion OAuth'),
    testUrl: 'https://api.notion.com/v1/users/me',
    testHeaders: authHeaders('access_token', 'Bearer ', { 'Notion-Version': '2026-12-01' }),
  },
  {
    id: 'linear', name: 'Linear', authType: 'oauth',
    testingNote: 'Sync issues, projects, and team roadmaps.',
    oauth: {
      authorizeUrl: 'https://linear.app/oauth/authorize',
      tokenUrl: 'https://api.linear.app/oauth/token',
      scopes: ['read'],
    },
    fields: clientFields('Linear OAuth'),
  },
  {
    id: 'gitlab', name: 'GitLab', authType: 'oauth',
    testingNote: 'Sync projects, merge requests, issues, and pipelines.',
    oauth: {
      authorizeUrl: 'https://gitlab.com/oauth/authorize',
      tokenUrl: 'https://gitlab.com/oauth/token',
      scopes: ['read_api', 'read_user', 'read_repository'],
    },
    fields: [
      { key: 'client_id', label: 'Application ID', placeholder: 'GitLab OAuth Application ID' },
      { key: 'client_secret', label: 'Secret', placeholder: 'GitLab OAuth Application Secret', secret: true },
      { key: 'gitlab_url', label: 'GitLab URL (self-hosted)', placeholder: 'https://gitlab.com' },
    ],
    testUrl: 'https://gitlab.com/api/v4/user',
    testHeaders: authHeaders('access_token'),
  },

  {
    id: 'microsoft-365', name: 'Microsoft 365', authType: 'oauth',
    testingNote: 'Beta connection through Microsoft Graph for mail, calendar, files, sites, and team conversations.',
    products: ['Outlook', 'OneDrive', 'SharePoint', 'Teams'],
    oauth: {
      authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read', 'Mail.Read', 'Calendars.Read', 'Files.Read.All', 'Sites.Read.All', 'ChannelMessage.Read.All'],
      extraParams: { prompt: 'select_account' },
    },
    fields: [
      { key: 'client_id', label: 'Application (client) ID', placeholder: 'Microsoft Entra application ID' },
      { key: 'client_secret', label: 'Client secret', placeholder: 'Microsoft Entra client secret', secret: true },
    ],
    testUrl: 'https://graph.microsoft.com/v1.0/me',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'dropbox', name: 'Dropbox', authType: 'oauth',
    testingNote: 'Beta connection for document and folder access.',
    oauth: {
      authorizeUrl: 'https://www.dropbox.com/oauth2/authorize',
      tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
      scopes: ['account_info.read', 'files.metadata.read', 'files.content.read', 'sharing.read'],
      extraParams: { token_access_type: 'offline' },
    },
    fields: [
      { key: 'client_id', label: 'App key', placeholder: 'Dropbox app key' },
      { key: 'client_secret', label: 'App secret', placeholder: 'Dropbox app secret', secret: true },
    ],
    testUrl: 'https://api.dropboxapi.com/2/users/get_current_account',
    testMethod: 'POST',
    testHeaders: authHeaders('access_token', 'Bearer ', { 'content-type': 'application/json' }),
    testBody: () => 'null',
  },
  {
    id: 'box', name: 'Box', authType: 'oauth',
    testingNote: 'Beta connection for enterprise files and content.',
    oauth: {
      authorizeUrl: 'https://account.box.com/api/oauth2/authorize',
      tokenUrl: 'https://api.box.com/oauth2/token',
      scopes: [],
    },
    fields: clientFields('Box OAuth'),
    testUrl: 'https://api.box.com/2.0/users/me',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'asana', name: 'Asana', authType: 'api_key',
    testingNote: 'Beta personal-token connection for projects, tasks, comments, and status.',
    fields: apiKeyFields('Personal access token', 'Asana personal access token'),
    testUrl: 'https://app.asana.com/api/1.0/users/me',
    testHeaders: authHeaders('api_key'),
  },
  {
    id: 'clickup', name: 'ClickUp', authType: 'api_key',
    testingNote: 'Beta personal-token connection for tasks, docs, projects, and comments.',
    fields: apiKeyFields('Personal API token', 'ClickUp personal API token'),
    testUrl: 'https://api.clickup.com/api/v2/user',
    testHeaders: authHeaders('api_key', ''),
  },
  {
    id: 'monday', name: 'monday.com', authType: 'api_key',
    testingNote: 'Beta API-token connection for boards, items, updates, and workdocs.',
    fields: apiKeyFields('API token', 'monday.com API token'),
    testUrl: 'https://api.monday.com/v2',
    testMethod: 'POST',
    testHeaders: authHeaders('api_key', '', { 'content-type': 'application/json' }),
    testBody: () => JSON.stringify({ query: 'query { me { id name } }' }),
  },
  {
    id: 'perplexity', name: 'Perplexity', authType: 'api_key',
    testingNote: 'Beta API connection for research workflows and generated answers.',
    fields: apiKeyFields('API key', 'pplx-...'),
    testUrl: 'https://api.perplexity.ai/v1/models',
    testHeaders: authHeaders('api_key'),
  },
  {
    id: 'canva', name: 'Canva', authType: 'oauth',
    testingNote: 'Beta OAuth connection for designs, documents, and presentations.',
    oauth: {
      authorizeUrl: 'https://www.canva.com/api/oauth/authorize',
      tokenUrl: 'https://api.canva.com/rest/v1/oauth/token',
      scopes: ['profile:read', 'design:meta:read', 'design:content:read', 'folder:read', 'asset:read', 'comment:read'],
      pkce: true,
      tokenClientAuth: 'basic',
    },
    fields: clientFields('Canva integration'),
    testUrl: 'https://api.canva.com/rest/v1/users/me/profile',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'airtable', name: 'Airtable', authType: 'api_key',
    testingNote: 'Beta personal-token connection for bases, tables, records, and comments.',
    fields: apiKeyFields('Personal access token', 'pat...'),
    testUrl: 'https://api.airtable.com/v0/meta/whoami',
    testHeaders: authHeaders('api_key'),
  },
  {
    id: 'miro', name: 'Miro', authType: 'oauth',
    testingNote: 'Beta OAuth connection for boards, cards, notes, and diagrams.',
    oauth: {
      authorizeUrl: 'https://miro.com/oauth/authorize',
      tokenUrl: 'https://api.miro.com/v1/oauth/token',
      scopes: ['boards:read', 'team:read'],
    },
    fields: clientFields('Miro app'),
    testUrl: 'https://api.miro.com/v2/boards?limit=1',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'atlassian', name: 'Atlassian', authType: 'oauth',
    testingNote: 'Beta shared Atlassian OAuth connection for work and knowledge context.',
    products: ['Jira', 'Confluence', 'Trello'],
    oauth: {
      authorizeUrl: 'https://auth.atlassian.com/authorize',
      tokenUrl: 'https://auth.atlassian.com/oauth/token',
      scopes: ['read:me', 'read:jira-work', 'read:confluence-content.all', 'read:confluence-space.summary', 'offline_access'],
      extraParams: { audience: 'api.atlassian.com', prompt: 'consent' },
      tokenRequestFormat: 'json',
    },
    fields: clientFields('Atlassian OAuth'),
    testUrl: 'https://api.atlassian.com/oauth/token/accessible-resources',
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'hubspot', name: 'HubSpot', authType: 'api_key',
    testingNote: 'Beta private-app connection for contacts, companies, deals, and activity.',
    fields: apiKeyFields('Private app access token', 'pat-...'),
    testUrl: 'https://api.hubapi.com/crm/v3/objects/contacts?limit=1&archived=false',
    testHeaders: authHeaders('api_key'),
  },
  {
    id: 'salesforce', name: 'Salesforce', authType: 'oauth',
    testingNote: 'Beta OAuth connection for accounts, contacts, opportunities, and activity.',
    oauth: {
      authorizeUrl: 'https://login.salesforce.com/services/oauth2/authorize',
      tokenUrl: 'https://login.salesforce.com/services/oauth2/token',
      scopes: ['api', 'refresh_token'],
    },
    fields: [
      { key: 'client_id', label: 'Consumer key', placeholder: 'Salesforce connected app consumer key' },
      { key: 'client_secret', label: 'Consumer secret', placeholder: 'Salesforce connected app consumer secret', secret: true },
    ],
    testUrl: (c) => c.instance_url ? `${instanceBase(c.instance_url)}/services/oauth2/userinfo` : undefined,
    testHeaders: authHeaders('access_token'),
  },
  {
    id: 'attio', name: 'Attio', authType: 'api_key',
    testingNote: 'Beta access-token connection for people, companies, lists, and notes.',
    fields: apiKeyFields('Access token', 'Attio access token'),
    testUrl: 'https://api.attio.com/v2/self',
    testHeaders: authHeaders('api_key'),
  },
  {
    id: 'clay', name: 'Clay', authType: 'api_key',
    testingNote: 'Beta API-key connection for enrichment and prospecting workflows.',
    fields: apiKeyFields('API key', 'Clay API key'),
  },
];

const integrations = new Map<string, IntegrationDef>(
  defaults.map(def => [def.id, { ...def, availability: 'ready' }]),
);

function copyIntegration(def: IntegrationDef): IntegrationDef {
  const { testHeaders, testBody, testUrl, ...data } = def;
  return { ...structuredClone(data), testHeaders, testBody, testUrl };
}

export function listIntegrations(): IntegrationDef[] {
  return Array.from(integrations.values(), copyIntegration);
}

export function getIntegration(id: string, config?: Record<string, unknown>): IntegrationDef | undefined {
  const def = integrations.get(id);
  if (!def) return undefined;
  const copy = copyIntegration(def);
  if (id === 'gitlab' && copy.oauth && config?.gitlab_url) {
    if (typeof config.gitlab_url !== 'string') throw new Error('Invalid GitLab instance URL');
    const base = instanceBase(config.gitlab_url);
    copy.oauth.authorizeUrl = `${base}/oauth/authorize`;
    copy.oauth.tokenUrl = `${base}/oauth/token`;
    copy.testUrl = `${base}/api/v4/user`;
  }
  return copy;
}

export function registerIntegration(def: IntegrationDef): void {
  const copy = copyIntegration(def);
  validateIntegrationId(copy.id);
  if (copy.oauth) {
    validateProviderEndpoint(copy.oauth.authorizeUrl, 'authorization');
    validateProviderEndpoint(copy.oauth.tokenUrl, 'token');
  }
  if (typeof copy.testUrl === 'string') validateProviderEndpoint(copy.testUrl, 'test');
  integrations.set(copy.id, copy);
}

export type IntegrationPublicStatus = {
  status: 'active' | 'configured' | 'disconnected';
  connected_at?: string | number;
  expected_scope?: string;
  granted_scope?: string;
  scope_mismatch?: boolean;
};

export function integrationPublicStatus(
  def: IntegrationDef,
  config: Record<string, unknown>,
): IntegrationPublicStatus {
  if (def.authType === 'builtin' || def.authType === 'local') return { status: 'active' };
  if (def.authType === 'api_key') {
    const keys = def.fields?.filter(field => field.secret).map(field => field.key);
    const active = (keys?.length ? keys : ['api_key']).every(key => credential(config[key]));
    return { status: active ? 'active' : 'disconnected' };
  }

  const { configured, refreshable } = oauthCredentials(def.id, config, def.oauth?.tokenUrl);
  const valid = tokenExpiry(config.expires_at) > Date.now();
  const connected = Boolean((valid && credential(config.access_token)) || refreshable);
  const grantedScope = typeof config.granted_scope === 'string' ? config.granted_scope : undefined;
  const granted = new Set(grantedScope?.split(/[\s,]+/));
  // offline_access grants a refresh token and may be absent from the access token's scopes.
  if (credential(config.refresh_token)) granted.add('offline_access');
  const missing = def.oauth?.scopes.some(scope => !granted.has(scope));
  return {
    status: connected ? 'active' : configured ? 'configured' : 'disconnected',
    connected_at: typeof config.connected_at === 'string' || typeof config.connected_at === 'number'
      ? config.connected_at : undefined,
    expected_scope: def.oauth?.scopes.join(' '),
    granted_scope: grantedScope,
    scope_mismatch: (connected && grantedScope !== undefined && missing) || undefined,
  };
}
