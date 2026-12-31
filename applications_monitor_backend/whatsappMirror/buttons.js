/** custom_id prefixes for the WhatsApp mirror's Discord buttons. Shared so modules do not import each other. */
export const DRAFT_PREFIX = 'wa:draft:';
export const NOTES_PREFIX = 'wa:notes:';
export const APPROVE_PREFIX = 'wa:approve:';

const button = (label, customId, style = 2) => ({ type: 2, style, label, custom_id: customId.slice(0, 100) });

/** One action row: AI draft first, then any signal actions. */
export function tagButtons({ groupId, notesSignalId, approveSignalId, draft = true }) {
  const row = [];
  if (draft && groupId) row.push(button('AI draft', `${DRAFT_PREFIX}${groupId}`));
  if (notesSignalId) row.push(button('Add to Notes to AI', `${NOTES_PREFIX}${notesSignalId}`, 1));
  if (approveSignalId) row.push(button('Mark resume approved', `${APPROVE_PREFIX}${approveSignalId}`, 3));
  return row.length ? [{ type: 1, components: row }] : undefined;
}
