/**
 * What the intake page asks. Mirrors the interview in agency-engine
 * (onboarding/client-onboarding-guide.md, section 4) so the onboarding
 * skill can read the answers straight into the Client Pack. Change both
 * together.
 */

export interface Field {
  key: string;
  label: string;
  hint?: string;
  kind: 'text' | 'textarea' | 'url' | 'choice';
  choices?: string[];
  max: number;
}

export interface Section {
  key: string;
  title: string;
  intro?: string;
  fields: Field[];
}

const t = (key: string, label: string, hint?: string): Field => ({ key, label, hint, kind: 'text', max: 300 });
const ta = (key: string, label: string, hint?: string): Field => ({ key, label, hint, kind: 'textarea', max: 2000 });
const url = (key: string, label: string, hint?: string): Field => ({ key, label, hint, kind: 'url', max: 500 });

export const SECTIONS: Section[] = [
  {
    key: 'business',
    title: 'Your business',
    fields: [
      t('business_name', 'Business name, as customers know it'),
      url('website', 'Website or online store link'),
      t('social_handles', 'Social media accounts', 'For example @yourbrand on Instagram, Facebook Page name, TikTok'),
      t('approver_name', 'Who approves our work?', 'Name and role, plus a backup person if there is one'),
      { key: 'contact_channel', label: 'How should we reach the approver?', kind: 'choice', choices: ['WhatsApp', 'Email'], max: 20 },
      ta('help_with', 'What do you want help with?', 'Ads, social content, your store, customer messages, research, stock'),
    ],
  },
  {
    key: 'goals',
    title: 'Goals and numbers',
    intro: 'Rough numbers are fine. Leave out anything you would rather discuss on the call.',
    fields: [
      ta('main_goal', 'Your main goal, and by when'),
      t('ad_budget', 'Monthly ad budget', 'For example R5 000 a month, or "not advertising yet"'),
      t('monthly_sales', 'Current monthly sales and average order value'),
      ta('margins', 'Margins or unit costs for your main products'),
    ],
  },
  {
    key: 'brand',
    title: 'Brand and voice',
    fields: [
      t('three_words', 'Three words for how you want to sound'),
      ta('sound_like', 'Brands you would like to sound like, and brands you never want to sound like'),
      ta('brand_style', 'Colours, fonts and words you never use'),
      url('brand_files', 'Link to your logo and brand files', 'A Google Drive or Dropbox folder link, shared view-only'),
    ],
  },
  {
    key: 'offers',
    title: 'Products and offers',
    fields: [
      ta('push_first', 'Products or services to push first'),
      ta('prices', 'Approved prices, bundles and deals you are happy to run', 'Or a link to your price list'),
      ta('terms', 'Delivery, returns and payment terms'),
      ta('guarantees', 'Any guarantees you offer in writing'),
    ],
  },
  {
    key: 'audience',
    title: 'Your customers',
    fields: [
      ta('who_buys', 'Who buys from you today, and who you want to buy'),
      ta('why_buy', 'Why people buy, and why some don\'t'),
      ta('customer_words', 'Phrases your customers use', 'From reviews or messages. Please leave out customers\' names and numbers'),
    ],
  },
  {
    key: 'rules',
    title: 'Industry and proof',
    fields: [
      t('industry', 'Your industry', 'For example skincare, clothing, food, a service business'),
      ta('proof', 'Certificates, test reports or spec sheets you have'),
      ta('testimonials', 'Reviews or testimonials you have permission to use'),
    ],
  },
  {
    key: 'competitors',
    title: 'Competitors',
    fields: [
      ta('competitors', 'Who you lose sales to, and brands you admire'),
      ta('watch', 'Hashtags, categories or marketplaces we should watch'),
    ],
  },
  {
    key: 'channels',
    title: 'Channels and tools',
    fields: [
      { key: 'store_platform', label: 'Your online store runs on', kind: 'choice', choices: ['Shopify', 'WooCommerce', 'Other', 'No online store'], max: 40 },
      ta('ad_accounts', 'Ad accounts you have', 'For example Meta (Facebook and Instagram) ads, Google ads, TikTok ads'),
      ta('messaging_tools', 'Email and WhatsApp tools you use', 'For example WhatsApp Business app, Ledgerly, Mailchimp'),
      ta('who_has_access', 'Who else has access to these accounts today?'),
      t('opt_ins', 'Where customer marketing opt-ins are recorded'),
    ],
  },
  {
    key: 'stock',
    title: 'Stock',
    intro: 'Skip this section if you do not sell physical products.',
    fields: [
      ta('suppliers', 'Suppliers, lead times and minimum orders'),
      t('stock_thresholds', 'When should we warn you that stock is low?'),
    ],
  },
  {
    key: 'approvals',
    title: 'Approvals',
    fields: [
      t('reply_speed', 'How fast can you usually reply to an approval request?'),
      ta('without_asking', 'Anything we may do without asking you first?', 'Normally only research and drafts'),
    ],
  },
];

export const ALL_FIELDS: Field[] = SECTIONS.flatMap((s) => s.fields);

export interface AccessStep {
  key: string;
  title: string;
  how: string;
  /** Shown instead of "how" when the step can't be done yet (a setting is missing). */
  notYet?: string;
}

/**
 * Access is always given by invite to the agency, never by sharing a login.
 * {email} and {metaId} come from AGENCY_ACCESS_EMAIL and AGENCY_META_BUSINESS_ID.
 */
export function accessSteps(email: string, metaId: string | null): AccessStep[] {
  return [
    {
      key: 'meta_partner',
      title: 'Facebook, Instagram and Meta ads: add us as a partner',
      how: `In Meta Business Suite, open Settings, then Business settings, then Partners. Choose Add, then "Give a partner access to your assets", and enter our business ID ${metaId ?? ''}. Give access to your Facebook Page, Instagram account and ad account.`,
      notYet: metaId ? undefined : 'We will send you our Meta business ID before this step. You can leave it for now.',
    },
    {
      key: 'shopify_collaborator',
      title: 'Shopify: accept our collaborator request',
      how: 'We send a collaborator request to your store. Accept it in Shopify admin, under Settings, then Users, then Collaborators. You choose what we can see and can remove us at any time.',
    },
    {
      key: 'woocommerce_user',
      title: 'WooCommerce: add a user for us',
      how: `In WordPress, open Users, then Add New, and add ${email} with the Shop Manager role. WordPress emails us an invite.`,
    },
    {
      key: 'google_invites',
      title: 'Google Business Profile and Google Analytics',
      how: `Business Profile: add ${email} as a Manager (Business Profile settings, then Managers). Google Analytics: Admin, then Property access management, add ${email} as a Viewer.`,
    },
    {
      key: 'brand_folder',
      title: 'Logo, brand files and product photos',
      how: `Share a Google Drive or Dropbox folder with ${email}, view only, or paste its link in the Brand section above.`,
    },
  ];
}

export const ACCESS_CHOICES = ['not_yet', 'done', 'not_applicable'] as const;
export type AccessChoice = (typeof ACCESS_CHOICES)[number];

/** Something that looks like a password or a secret key. The page refuses to save it. */
export function looksLikeSecret(value: string, kind: Field['kind']): boolean {
  if (/\b(pass(word|wd)?|wagwoord|pwd|pin|login\s*code|otp)\s*(is|:|=)/i.test(value)) return true;
  if (/\b(pin|otp|wagwoord|password)\s*#?\s*\d{4,}\b/i.test(value)) return true;
  if (kind === 'url') return false;
  // Ignore web links: a long shop or tracking link is not a key.
  const text = value.replace(/https?:\/\/\S+/gi, ' ');
  return /\b(sk|pk|rk|ghp|gho|xox[abpr]|EAA)[-_]?[A-Za-z0-9_-]{12,}/.test(text) || /[A-Za-z0-9_+/=-]{40,}/.test(text);
}
