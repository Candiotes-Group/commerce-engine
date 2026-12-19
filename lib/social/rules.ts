/**
 * What each network accepts, in one place, so a post queued by an agent
 * (schedule_post) and a post from a weekly plan are checked the same way.
 */

export interface PostShape {
  platforms: string[];
  kind: string;
  caption?: string | null;
  pictures: number;      // number of pictures (links, Nextcloud paths or Drive files)
  video: boolean;        // a video (public link or Drive file)
  link?: string | null;
}

export const PLATFORMS = ['instagram', 'facebook', 'linkedin'] as const;
export const KINDS = ['image', 'carousel', 'story', 'reel', 'text'] as const;

/** The first reason this post can't be published as described, or null if it can. */
export function shapeProblem(p: PostShape): string | null {
  if (!p.platforms.length) return 'name at least one platform';
  const bad = p.platforms.find((x) => !(PLATFORMS as readonly string[]).includes(x));
  if (bad) return `"${bad}" is not a platform this app posts to (instagram, facebook, linkedin)`;
  if (!(KINDS as readonly string[]).includes(p.kind)) return `"${p.kind}" is not a post kind (image, carousel, story, reel, text)`;
  const n = p.pictures;
  const onlyLinkedIn = p.platforms.every((x) => x === 'linkedin');
  if (p.kind === 'image' && n !== 1) return 'image needs exactly 1 picture';
  if (p.kind === 'carousel' && (n < 2 || n > (onlyLinkedIn ? 20 : 10))) return `carousel needs 2 to ${onlyLinkedIn ? 20 : 10} pictures`;
  if (p.kind === 'carousel' && p.video) return 'a carousel takes pictures only';
  if (p.platforms.includes('linkedin') && !['text', 'image', 'carousel'].includes(p.kind)) return 'LinkedIn takes text, image and carousel posts only.';
  if (p.platforms.includes('linkedin') && p.kind !== 'text' && p.link) return 'On LinkedIn a link goes on a text post (shown as a link card), not with pictures; put the link in the caption instead.';
  if (p.kind === 'story' && !n && !p.video) return 'story needs a picture or a video';
  if (p.kind === 'story' && n && p.video) return 'story takes one picture or one video, not both';
  if (p.kind === 'story' && n > 1) return 'story takes one picture';
  if (p.kind === 'reel' && !p.video) return 'reel needs a video';
  if (p.kind === 'reel' && n) return 'reel takes a video, not pictures';
  if ((p.kind === 'image' || p.kind === 'text') && p.video) return `${p.kind} post takes no video`;
  if (p.kind === 'text' && p.platforms.includes('instagram')) return 'Instagram has no text-only posts.';
  if (p.kind === 'text' && !p.caption && !p.link) return 'text post needs a caption or link';
  if (p.kind === 'text' && n) return 'A text post takes no pictures.';
  if ((p.caption ?? '').length > 2200) return 'caption is over 2,200 characters (Instagram limit)';
  return null;
}
