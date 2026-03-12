/**
 * nostr.ts — Ulendo Nostr Integration
 * Reviews · Marketplace Listings · Encrypted DMs · Escrow Bookings
 */

import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  verifyEvent,
  SimplePool,
  nip19,
  nip04,
  type Event,
  type Filter,
} from "nostr-tools";

export const RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.snort.social",
];

const REVIEW_TAG  = "ulendo-review";
const LISTING_TAG = "ulendo-listing";
const BOOKING_TAG = "ulendo-booking";
const APP_TAG     = "ulendo";

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface NostrIdentity {
  secretKey: Uint8Array;
  publicKey: string;
  npub: string;
  nsec: string;
}

export interface UlendoReview {
  id: string;
  pubkey: string;
  npub: string;
  content: string;
  destination: string;
  destinationName: string;
  rating?: number;
  createdAt: number;
  zaps: number;
  verified: boolean;
  raw: Event;
}

export type ListingCategory = "guide" | "transport" | "stay" | "restaurant";

export interface MarketplaceListing {
  id: string;
  pubkey: string;
  npub: string;
  name: string;
  category: ListingCategory;
  description: string;
  area: string;
  priceAmount: number;
  priceUnit: string;
  lud16: string;
  phone?: string;
  photos: string[];   // nostr.build URLs
  createdAt: number;
  verified: boolean;
  raw: Event;
}

export interface NostrDM {
  id: string;
  senderPubkey: string;
  recipientPubkey: string;
  content: string;       // decrypted
  createdAt: number;
  raw: Event;
}

export type EscrowStatus = "held" | "released" | "refunded" | "disputed";

export interface EscrowBooking {
  id: string;
  travelerNpub: string;
  providerNpub: string;
  providerLud16: string;
  travelerLud16: string;
  listingName: string;
  amountSats: number;
  paymentHash: string;
  status: EscrowStatus;
  createdAt: number;
  raw: Event;
}

// ─── POOL ─────────────────────────────────────────────────────────────────────
let _pool: SimplePool | null = null;
export function getPool(): SimplePool {
  if (!_pool) _pool = new SimplePool();
  return _pool;
}
export function closePool(): void {
  if (_pool) { _pool.close(RELAYS); _pool = null; }
}

// ─── IDENTITY ─────────────────────────────────────────────────────────────────
export function generateIdentity(): NostrIdentity {
  const secretKey = generateSecretKey();
  const publicKey = getPublicKey(secretKey);
  return { secretKey, publicKey, npub: nip19.npubEncode(publicKey), nsec: nip19.nsecEncode(secretKey) };
}

export function loadIdentity(nsec: string): NostrIdentity {
  const decoded = nip19.decode(nsec);
  if (decoded.type !== "nsec") throw new Error("Invalid nsec");
  const secretKey = decoded.data as Uint8Array;
  const publicKey = getPublicKey(secretKey);
  return { secretKey, publicKey, npub: nip19.npubEncode(publicKey), nsec };
}

export function saveIdentity(identity: NostrIdentity): void {
  if (typeof window === "undefined") return;
  localStorage.setItem("ulendo_nsec", identity.nsec);
  localStorage.setItem("ulendo_npub", identity.npub);
}

export function getSavedIdentity(): NostrIdentity | null {
  if (typeof window === "undefined") return null;
  const nsec = localStorage.getItem("ulendo_nsec");
  if (!nsec) return null;
  try { return loadIdentity(nsec); } catch { return null; }
}

export function shortNpub(npub: string): string {
  return npub.slice(0, 9) + "…" + npub.slice(-4);
}

// ─── REVIEWS ──────────────────────────────────────────────────────────────────
export async function fetchReviews(destinationId?: string, limit = 50): Promise<UlendoReview[]> {
  const pool = getPool();
  const filter: Filter = { kinds: [1], "#t": [REVIEW_TAG], limit };
  if (destinationId) filter["#d"] = [destinationId];
  const events = await pool.querySync(RELAYS, filter);
  return events
    .filter(e => verifyEvent(e))
    .map(parseReviewEvent)
    .filter((r): r is UlendoReview => r !== null)
    .sort((a, b) => b.createdAt - a.createdAt);
}

function parseReviewEvent(event: Event): UlendoReview | null {
  try {
    return {
      id: event.id,
      pubkey: event.pubkey,
      npub: nip19.npubEncode(event.pubkey),
      content: event.content,
      destination: event.tags.find(t => t[0] === "d")?.[1] ?? "unknown",
      destinationName: event.tags.find(t => t[0] === "destination")?.[1] ?? "",
      rating: parseInt(event.tags.find(t => t[0] === "rating")?.[1] ?? "0") || undefined,
      createdAt: event.created_at,
      zaps: 0,
      verified: true,
      raw: event,
    };
  } catch { return null; }
}

export async function publishReview(
  identity: NostrIdentity,
  destinationId: string,
  destinationName: string,
  content: string,
  rating?: number
): Promise<Event> {
  const tags: string[][] = [
    ["t", REVIEW_TAG], ["t", APP_TAG],
    ["d", destinationId], ["destination", destinationName],
    ["l", "malawi"], ["client", "ulendo"],
  ];
  if (rating !== undefined) tags.push(["rating", rating.toString()]);
  const signed = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags, content }, identity.secretKey);
  const pool = getPool();
  await Promise.any(pool.publish(RELAYS, signed));
  return signed;
}

export function subscribeToReviews(destinationId: string | undefined, onReview: (r: UlendoReview) => void): () => void {
  const pool = getPool();
  const filter: Filter = { kinds: [1], "#t": [REVIEW_TAG], since: Math.floor(Date.now() / 1000) };
  if (destinationId) filter["#d"] = [destinationId];
  const sub = pool.subscribeMany(RELAYS, [filter], {
    onevent(event: Event) {
      if (!verifyEvent(event)) return;
      const r = parseReviewEvent(event);
      if (r) onReview(r);
    },
  });
  return () => sub.close();
}

// ─── MARKETPLACE LISTINGS ─────────────────────────────────────────────────────
export async function fetchListings(category?: ListingCategory, limit = 100): Promise<MarketplaceListing[]> {
  const pool = getPool();
  const filter: Filter = { kinds: [30402], "#t": [LISTING_TAG], limit };
  if (category) filter["#c"] = [category];
  const events = await pool.querySync(RELAYS, filter);
  return events
    .filter(e => verifyEvent(e))
    .map(parseListing)
    .filter((l): l is MarketplaceListing => l !== null)
    .sort((a, b) => b.createdAt - a.createdAt);
}

function parseListing(event: Event): MarketplaceListing | null {
  try {
    const get = (key: string) => event.tags.find(t => t[0] === key)?.[1] ?? "";
    const name = get("title");
    const category = get("c") as ListingCategory;
    const lud16 = get("lud16");
    if (!name || !category || !lud16) return null;
    const photos = event.tags.filter(t => t[0] === "image").map(t => t[1]);
    return {
      id: event.id,
      pubkey: event.pubkey,
      npub: nip19.npubEncode(event.pubkey),
      name, category,
      description: event.content,
      area: get("location"),
      priceAmount: parseInt(get("price_sats")) || 0,
      priceUnit: get("price_unit") || "per day",
      lud16,
      phone: get("phone") || undefined,
      photos,
      createdAt: event.created_at,
      verified: true,
      raw: event,
    };
  } catch { return null; }
}

export async function publishListing(
  identity: NostrIdentity,
  listing: {
    name: string;
    category: ListingCategory;
    description: string;
    area: string;
    priceAmount: number;
    priceUnit: string;
    lud16: string;
    phone?: string;
    photos?: string[];
  }
): Promise<Event> {
  const uniqueId = `ulendo-${listing.category}-${Date.now()}`;
  const tags: string[][] = [
    ["d", uniqueId],
    ["title", listing.name],
    ["c", listing.category],
    ["t", LISTING_TAG], ["t", APP_TAG],
    ["location", listing.area],
    ["price_sats", listing.priceAmount.toString()],
    ["price_unit", listing.priceUnit],
    ["lud16", listing.lud16],
    ["l", "malawi"],
    ["client", "ulendo"],
  ];
  if (listing.phone) tags.push(["phone", listing.phone]);
  if (listing.photos) listing.photos.forEach(url => tags.push(["image", url]));

  const signed = finalizeEvent(
    { kind: 30402, created_at: Math.floor(Date.now() / 1000), tags, content: listing.description },
    identity.secretKey
  );
  const pool = getPool();
  await Promise.any(pool.publish(RELAYS, signed));
  return signed;
}

export function subscribeToListings(category: ListingCategory | undefined, onListing: (l: MarketplaceListing) => void): () => void {
  const pool = getPool();
  const filter: Filter = { kinds: [30402], "#t": [LISTING_TAG], since: Math.floor(Date.now() / 1000) };
  if (category) filter["#c"] = [category];
  const sub = pool.subscribeMany(RELAYS, [filter], {
    onevent(event: Event) {
      if (!verifyEvent(event)) return;
      const l = parseListing(event);
      if (l) onListing(l);
    },
  });
  return () => sub.close();
}

// ─── ENCRYPTED DMs (NIP-04) ───────────────────────────────────────────────────
export async function sendDM(
  senderIdentity: NostrIdentity,
  recipientPubkey: string,
  message: string
): Promise<Event> {
  const encrypted = await nip04.encrypt(senderIdentity.secretKey, recipientPubkey, message);
  const signed = finalizeEvent({
    kind: 4,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["p", recipientPubkey]],
    content: encrypted,
  }, senderIdentity.secretKey);
  const pool = getPool();
  await Promise.any(pool.publish(RELAYS, signed));
  return signed;
}

export async function fetchDMs(identity: NostrIdentity, peerPubkey: string): Promise<NostrDM[]> {
  const pool = getPool();
  // Fetch messages sent by me to peer AND by peer to me
  const [sent, received] = await Promise.all([
    pool.querySync(RELAYS, { kinds: [4], authors: [identity.publicKey], "#p": [peerPubkey], limit: 100 }),
    pool.querySync(RELAYS, { kinds: [4], authors: [peerPubkey], "#p": [identity.publicKey], limit: 100 }),
  ]);

  const all: NostrDM[] = [];
  for (const event of [...sent, ...received]) {
    try {
      const peerKey = event.pubkey === identity.publicKey ? peerPubkey : event.pubkey;
      const content = await nip04.decrypt(identity.secretKey, peerKey, event.content);
      all.push({
        id: event.id,
        senderPubkey: event.pubkey,
        recipientPubkey: event.tags.find(t => t[0] === "p")?.[1] ?? "",
        content,
        createdAt: event.created_at,
        raw: event,
      });
    } catch { /* skip undecodable */ }
  }

  return all.sort((a, b) => a.createdAt - b.createdAt);
}

export function subscribeToDMs(
  identity: NostrIdentity,
  peerPubkey: string,
  onMessage: (dm: NostrDM) => void
): () => void {
  const pool = getPool();
  const sub = pool.subscribeMany(RELAYS, [
    { kinds: [4], authors: [identity.publicKey], "#p": [peerPubkey], since: Math.floor(Date.now() / 1000) },
    { kinds: [4], authors: [peerPubkey], "#p": [identity.publicKey], since: Math.floor(Date.now() / 1000) },
  ], {
    async onevent(event: Event) {
      try {
        const peerKey = event.pubkey === identity.publicKey ? peerPubkey : event.pubkey;
        const content = await nip04.decrypt(identity.secretKey, peerKey, event.content);
        onMessage({
          id: event.id,
          senderPubkey: event.pubkey,
          recipientPubkey: event.tags.find(t => t[0] === "p")?.[1] ?? "",
          content,
          createdAt: event.created_at,
          raw: event,
        });
      } catch { /* skip */ }
    },
  });
  return () => sub.close();
}

// ─── ESCROW BOOKINGS ──────────────────────────────────────────────────────────
export async function publishEscrowBooking(
  travelerIdentity: NostrIdentity,
  booking: {
    providerNpub: string;
    providerLud16: string;
    travelerLud16: string;
    listingName: string;
    amountSats: number;
    paymentHash: string;
  }
): Promise<Event> {
  const bookingId = `ulendo-booking-${Date.now()}`;
  const tags: string[][] = [
    ["d", bookingId],
    ["t", BOOKING_TAG], ["t", APP_TAG],
    ["p", booking.providerNpub.startsWith("npub") ? nip19.decode(booking.providerNpub).data as string : booking.providerNpub],
    ["provider_lud16", booking.providerLud16],
    ["traveler_lud16", booking.travelerLud16],
    ["listing", booking.listingName],
    ["amount", booking.amountSats.toString()],
    ["payment_hash", booking.paymentHash],
    ["status", "held"],
  ];
  const signed = finalizeEvent({
    kind: 30403,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: `Escrow booking: ${booking.listingName} — ${booking.amountSats} sats held`,
  }, travelerIdentity.secretKey);
  const pool = getPool();
  await Promise.any(pool.publish(RELAYS, signed));
  return signed;
}

export async function fetchMyBookings(identity: NostrIdentity): Promise<EscrowBooking[]> {
  const pool = getPool();
  const events = await pool.querySync(RELAYS, {
    kinds: [30403],
    authors: [identity.publicKey],
    "#t": [BOOKING_TAG],
    limit: 50,
  });
  return events.map(parseBooking).filter((b): b is EscrowBooking => b !== null);
}

export async function fetchBookingsForProvider(identity: NostrIdentity): Promise<EscrowBooking[]> {
  const pool = getPool();
  const events = await pool.querySync(RELAYS, {
    kinds: [30403],
    "#p": [identity.publicKey],
    "#t": [BOOKING_TAG],
    limit: 50,
  });
  return events.map(parseBooking).filter((b): b is EscrowBooking => b !== null);
}

function parseBooking(event: Event): EscrowBooking | null {
  try {
    const get = (key: string) => event.tags.find(t => t[0] === key)?.[1] ?? "";
    return {
      id: event.id,
      travelerNpub: nip19.npubEncode(event.pubkey),
      providerNpub: get("p") ? nip19.npubEncode(get("p")) : "",
      providerLud16: get("provider_lud16"),
      travelerLud16: get("traveler_lud16"),
      listingName: get("listing"),
      amountSats: parseInt(get("amount")) || 0,
      paymentHash: get("payment_hash"),
      status: get("status") as EscrowStatus,
      createdAt: event.created_at,
      raw: event,
    };
  } catch { return null; }
}