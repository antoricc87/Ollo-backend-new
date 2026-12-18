/**
 * Ollie's shopping list → an Instacart cart link (Dec 18 2026). Shared by the
 * build_grocery_list tool (link made with the list) and the patient route
 * `POST /api/agent/grocery/:listId/instacart` ("Shop on Instacart" when the
 * first try failed or the link expired). The route never takes items from the
 * client: it rebuilds from the grocery_list card stored on the patient's own
 * thread (`thread.patientId` = the caller) and writes the new link back into
 * that card, so reopening the chat shows the same button.
 */
import prisma from "../../utility/prismaClient";
import { createShoppingLink, type GrocerySectionInput, type InstacartResult } from "../../utility/instacart/shoppingList";

/** The fields the card carries (`data`). */
export const cardFields = (r: InstacartResult) =>
  "url" in r ? { instacartUrl: r.url, instacartExpiresAt: r.expiresAt, instacartError: null } : { instacartUrl: null, instacartExpiresAt: null, instacartError: r.error };

/** The patient's chosen store, when they set one (else Instacart asks on its own page). */
const retailerOf = async (patientId: string) =>
  (await prisma.instacartPreferences.findUnique({ where: { patientId }, select: { retailer_key: true } }).catch(() => null))?.retailer_key ?? null;

export const linkForPatient = async (patientId: string, sections: GrocerySectionInput[]) => createShoppingLink(sections, { retailerKey: await retailerOf(patientId) });

type StoredCard = { type?: string; title?: string; data?: { listId?: string; sections?: GrocerySectionInput[] } & Record<string, unknown> };

/** undefined = no such list for this patient. A still-valid stored link is reused. */
export const refreshCardLink = async (patientId: string, listId: string, now = new Date()) => {
  const msg = await prisma.agentMessage.findFirst({
    where: { thread: { patientId }, cards: { array_contains: [{ type: "grocery_list", data: { listId } }] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, cards: true },
  });
  const cards = (Array.isArray(msg?.cards) ? msg!.cards : []) as StoredCard[];
  const i = cards.findIndex((c) => c?.type === "grocery_list" && c.data?.listId === listId);
  if (!msg || i < 0) return undefined;
  const data = cards[i].data!;
  const exp = typeof data.instacartExpiresAt === "string" ? Date.parse(data.instacartExpiresAt) : NaN;
  if (typeof data.instacartUrl === "string" && exp - now.getTime() > 60_000) return { url: data.instacartUrl, expiresAt: data.instacartExpiresAt as string };
  const r = await linkForPatient(patientId, Array.isArray(data.sections) ? data.sections : []);
  const next = cards.map((c, k) => (k === i ? { ...c, data: { ...data, ...cardFields(r) } } : c));
  await prisma.agentMessage.update({ where: { id: msg.id }, data: { cards: next as any } });
  return r;
};
