import { getSupabase } from '../supabase';
import { ToolError, type Json, type Tool } from './tools';
import { appConfigured } from '../meta/app';
import { chooseAccounts, createConnectLink, disconnect } from '../meta/connect';

/**
 * Connecting a business's Facebook Page and Instagram account to the shared
 * agency Meta app. Posting still goes through schedule_post; DMs through the
 * dm_channels rows these tools create (mode off).
 */
const obj = (properties: Json, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const approval = { type: 'string', description: 'Where the business owner\'s approval of this exact change is recorded, e.g. "Approvals Log 031"' };
const needApp = () => { if (!appConfigured()) throw new ToolError('The agency Meta app is not configured on this server yet (META_APP_ID / META_APP_SECRET).'); };

export const META_TOOLS: Tool[] = [
  {
    name: 'meta_connect',
    title: 'Connect Facebook Page and Instagram',
    description: 'Gives a one-time link (valid 15 minutes) for a person who manages this business\'s Facebook Page to sign in with Facebook and share the Page and its linked Instagram account. Accounts found are added switched off; then use meta_choose_accounts. Also renews a connection.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (slug, _a, ctx) => { needApp(); return createConnectLink(slug, ctx.baseUrl); },
  },
  {
    name: 'meta_status',
    title: 'Facebook and Instagram connection status',
    description: 'Shows who connected this business\'s Facebook Page through the agency app, which permissions they granted, which Pages and Instagram accounts were shared and which are switched on, and the DM channels and their modes.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(slug) {
      const db = getSupabase();
      const { data: client } = await db.from('clients').select('id').eq('slug', slug).maybeSingle();
      const [{ data: conns }, { data: accounts }, { data: dms }] = await Promise.all([
        db.from('meta_connections').select('fb_user_name, scopes, active, connected_at, updated_at').eq('client_slug', slug),
        db.from('social_accounts').select('platform, account_id, label, active, token_kind, last_check_ok, last_check_error').eq('client_slug', slug).in('platform', ['facebook', 'instagram']),
        client ? db.from('dm_channels').select('channel, account_id, mode, approval_ref, meta_app_id').eq('client_id', client.id) : Promise.resolve({ data: [] as any[] }),
      ]);
      return {
        connections: conns ?? [],
        accounts: (accounts ?? []).map((a) => ({ ...a, set_up: a.token_kind === 'page' ? 'connect link' : 'by hand (System User token)' })),
        dm_channels: dms ?? [],
      };
    },
  },
  {
    name: 'meta_choose_accounts',
    title: 'Switch connected Facebook Pages and Instagram accounts on or off',
    description: 'Chooses which connected Pages and Instagram accounts this business uses. Switching a Page on also subscribes it to messaging webhooks and adds a DM channel in mode off (the bot answers nobody until a prompt and mode are approved). Only switch on accounts that belong to this business, with the owner\'s approval.',
    inputSchema: obj({
      accounts: { type: 'array', items: obj({ platform: { type: 'string', enum: ['facebook', 'instagram'] }, id: { type: 'string' }, active: { type: 'boolean' } }, ['platform', 'id', 'active']) },
      approval_ref: approval,
    }, ['accounts', 'approval_ref']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(slug, a) {
      needApp();
      if (!a.approval_ref?.trim()) throw new ToolError('approval_ref is required.');
      // Pages first, so an Instagram account can find its Page.
      const items = [...(a.accounts ?? [])].sort((x: any, y: any) => (x.platform === 'facebook' ? -1 : 1) - (y.platform === 'facebook' ? -1 : 1));
      return chooseAccounts(slug, items);
    },
  },
  {
    name: 'meta_disconnect',
    title: 'Disconnect Facebook and Instagram',
    description: 'Switches off this business\'s connected Pages and Instagram accounts and removes their tokens. Accounts set up by hand are not touched. To remove the app on Facebook itself, the person goes to Facebook Settings > Business integrations.',
    inputSchema: obj({ approval_ref: approval }, ['approval_ref']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(slug, a) {
      if (!a.approval_ref?.trim()) throw new ToolError('approval_ref is required.');
      return disconnect(slug);
    },
  },
];
