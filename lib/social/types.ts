export type Platform = 'instagram' | 'facebook' | 'linkedin';

/**
 * image    - one picture (IG feed post / FB photo post)
 * carousel - 2-10 pictures (IG carousel / FB multi-photo post)
 * story    - one picture or video as a Story
 * reel     - one video as a Reel (Instagram only for now)
 * text     - Facebook or LinkedIn: a text or link post
 * (LinkedIn takes text, image and carousel; a carousel is a multi-image post.)
 * existing - a post we did not create, only here so it can be deleted
 */
export type PostKind = 'image' | 'carousel' | 'story' | 'reel' | 'text' | 'existing';

export type PostStatus =
  | 'scheduled'        // waiting for scheduled_at
  | 'processing'       // Instagram container created, waiting for Meta to finish it
  | 'publishing'       // claimed by a run right now
  | 'posted'
  | 'failed'           // Meta refused it; nothing was published. Safe to fix and reschedule.
  | 'needs_check'      // outcome unknown: may be live. A person checks before anything else happens.
  | 'cancelled'
  | 'delete_requested'
  | 'deleting'
  | 'deleted'
  | 'delete_failed';

export interface SocialAccount {
  id: string;
  client_slug: string;
  platform: Platform;
  account_id: string;      // Instagram professional account id, or Facebook Page id
  label: string | null;
  access_token: string;    // System User token (never-expiring) with access to this asset. Null for LinkedIn.
  token_kind?: 'system_user' | 'page'; // 'page': a Page token from the connect link (works for the linked Instagram account too)
  meta_connection_id?: string | null;
  linkedin_connection_id?: string | null; // LinkedIn: whose sign-in posts for this Page/profile (linkedin_connections.id)
  active: boolean;
}

export interface SocialPost {
  id: string;
  account_id: string;      // social_accounts.id
  kind: PostKind;
  caption: string | null;
  media_urls: string[] | null;   // public HTTPS URLs; Instagram needs JPEG for images
  media_paths?: string[] | null; // instead of media_urls: approved pictures, Nextcloud paths or "drive:<file id>"
  media_etags?: string[] | null; // each media_paths file's version when approved (Nextcloud ETag, Drive MD5)
  staged_paths?: string[] | null; // private bucket copies made for this post; removed once it is done
  video_url: string | null;
  link: string | null;
  scheduled_at: string;
  status: PostStatus;
  container_id: string | null;
  external_id: string | null;
  permalink: string | null;
  attempts: number;
  last_error: string | null;
  approval_ref: string | null;
}
