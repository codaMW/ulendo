/**
 * lightning.ts — Ulendo Lightning via Blink API
 * Production-ready: balance, invoices, payments, escrow, transactions
 */

// ── ENV-AWARE KEYS ─────────────────────────────────────────────────────────
const BLINK_API  = "https://api.blink.sv/graphql";
const BLINK_KEY  = (typeof import.meta !== "undefined" && (import.meta as any).env?.PUBLIC_BLINK_KEY)
  ?? "blink_GlNq60YGqNohrmrmUh4zSdiWx4JcixHkdvkddxt1h72hld73Gc9CWq2736ZZM6cE";
const BTC_WALLET = (typeof import.meta !== "undefined" && (import.meta as any).env?.PUBLIC_BLINK_WALLET)
  ?? "b15a2f06-1194-4e20-957d-261a779cce9a";

// ── TYPES ──────────────────────────────────────────────────────────────────
export interface LightningInvoice {
  paymentRequest: string;
  paymentHash: string;
  amountSats: number;
  description: string;
}

export interface PaymentStatus {
  paid: boolean;
  status: string;
}

export interface WalletBalance {
  sats: number;
}

export interface WalletTransaction {
  id: string;
  direction: "RECEIVE" | "SEND";
  amount: number;
  memo: string;
  status: string;
  createdAt: number;
}

// ── GQL HELPER ─────────────────────────────────────────────────────────────
async function gql(query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(BLINK_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": BLINK_KEY },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Blink API HTTP error: ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

// ── BALANCE ────────────────────────────────────────────────────────────────
export async function getBalance(): Promise<WalletBalance> {
  const data = await gql(`
    query Me {
      me {
        defaultAccount {
          wallets { id walletCurrency balance }
        }
      }
    }
  `);
  const wallets = data?.me?.defaultAccount?.wallets ?? [];
  const btc = wallets.find((w: any) => w.id === BTC_WALLET || w.walletCurrency === "BTC");
  return { sats: btc?.balance ?? 0 };
}

// ── TRANSACTIONS ────────────────────────────────────────────────────────────
export async function getTransactions(limit = 20): Promise<WalletTransaction[]> {
  const data = await gql(`
    query Transactions {
      me {
        defaultAccount {
          transactions(first: ${limit}) {
            edges {
              node {
                id
                status
                direction
                settlementAmount
                createdAt
                memo
              }
            }
          }
        }
      }
    }
  `);
  const edges = data?.me?.defaultAccount?.transactions?.edges ?? [];
  return edges.map((e: any) => ({
    id:        e.node.id,
    direction: e.node.direction as "RECEIVE" | "SEND",
    amount:    Math.abs(e.node.settlementAmount ?? 0),
    memo:      e.node.memo ?? "",
    status:    e.node.status ?? "PENDING",
    createdAt: typeof e.node.createdAt === "number"
      ? e.node.createdAt
      : Math.floor(new Date(e.node.createdAt).getTime() / 1000),
  }));
}

// ── CREATE INVOICE ──────────────────────────────────────────────────────────
export async function createInvoice(amountSats: number, description: string): Promise<LightningInvoice> {
  const data = await gql(`
    mutation LnInvoiceCreate($input: LnInvoiceCreateInput!) {
      lnInvoiceCreate(input: $input) {
        invoice { paymentRequest paymentHash satoshis }
        errors { message }
      }
    }
  `, { input: { walletId: BTC_WALLET, amount: amountSats, memo: description } });

  const result = data?.lnInvoiceCreate;
  if (result?.errors?.length) throw new Error(result.errors[0].message);
  return {
    paymentRequest: result.invoice.paymentRequest,
    paymentHash:    result.invoice.paymentHash,
    amountSats,
    description,
  };
}

// ── CHECK PAYMENT ────────────────────────────────────────────────────────────
export async function checkPayment(paymentRequest: string): Promise<PaymentStatus> {
  const data = await gql(`
    query LnInvoicePaymentStatus($input: LnInvoicePaymentStatusInput!) {
      lnInvoicePaymentStatus(input: $input) { status errors { message } }
    }
  `, { input: { paymentRequest } });
  const status = data?.lnInvoicePaymentStatus?.status ?? "PENDING";
  return { paid: status === "PAID", status };
}

// ── POLL PAYMENT ─────────────────────────────────────────────────────────────
export function pollPayment(paymentRequest: string, onPaid: (s: PaymentStatus) => void): () => void {
  let stopped = false;
  let attempts = 0;
  const poll = async () => {
    if (stopped || attempts++ >= 360) return;
    try {
      const s = await checkPayment(paymentRequest);
      if (s.paid) { onPaid(s); return; }
    } catch (e) { console.warn("Poll error:", e); }
    setTimeout(poll, 2000);
  };
  poll();
  return () => { stopped = true; };
}

// ── PAY TO LIGHTNING ADDRESS ──────────────────────────────────────────────────
export async function payToLightningAddress(
  lud16: string, amountSats: number, comment = "Ulendo booking"
): Promise<LightningInvoice> {
  if (!lud16?.includes("@")) throw new Error(`Invalid Lightning address: "${lud16}"`);
  const [username, domain] = lud16.split("@");
  const metaRes = await fetch(`https://${domain}/.well-known/lnurlp/${username}`);
  if (!metaRes.ok) throw new Error(`Could not reach ${domain} for ${lud16}`);
  const meta = await metaRes.json();
  if (meta.status === "ERROR") throw new Error(meta.reason ?? "LNURL error");
  const amountMsats = amountSats * 1000;
  if (amountMsats < meta.minSendable) throw new Error(`Minimum is ${Math.ceil(meta.minSendable / 1000)} sats`);
  if (amountMsats > meta.maxSendable) throw new Error(`Maximum is ${Math.floor(meta.maxSendable / 1000)} sats`);
  const url = new URL(meta.callback);
  url.searchParams.set("amount", amountMsats.toString());
  if (comment && meta.commentAllowed > 0)
    url.searchParams.set("comment", comment.slice(0, meta.commentAllowed));
  const invRes = await fetch(url.toString());
  if (!invRes.ok) throw new Error(`Failed to get invoice from ${lud16}`);
  const invData = await invRes.json();
  if (invData.status === "ERROR") throw new Error(invData.reason ?? "Invoice error");
  return { paymentRequest: invData.pr, paymentHash: invData.pr.slice(4, 68), amountSats, description: comment };
}

// ── SEND PAYMENT (BOLT11) ─────────────────────────────────────────────────────
export async function sendPayment(paymentRequest: string): Promise<{ status: string }> {
  const data = await gql(`
    mutation LnInvoicePaymentSend($input: LnInvoicePaymentSendInput!) {
      lnInvoicePaymentSend(input: $input) { status errors { message } }
    }
  `, { input: { walletId: BTC_WALLET, paymentRequest } });
  const result = data?.lnInvoicePaymentSend;
  if (result?.errors?.length) throw new Error(result.errors[0].message);
  return { status: result.status };
}

// ── SEND TO LIGHTNING ADDRESS ─────────────────────────────────────────────────
export async function sendToLightningAddress(
  lud16: string, amountSats: number, memo = "Ulendo payment"
): Promise<{ status: string }> {
  const inv = await payToLightningAddress(lud16, amountSats, memo);
  return sendPayment(inv.paymentRequest);
}

// ── ESCROW ────────────────────────────────────────────────────────────────────
export async function createEscrowInvoice(
  amountSats: number, listingName: string, providerLud16: string
): Promise<LightningInvoice> {
  return createInvoice(amountSats, `ESCROW: ${listingName} | provider: ${providerLud16}`);
}

export async function releaseEscrow(
  providerLud16: string, amountSats: number, listingName: string
): Promise<{ status: string }> {
  const fee = Math.max(10, Math.floor(amountSats * 0.015));
  return sendToLightningAddress(providerLud16, amountSats - fee, `Ulendo payment released: ${listingName}`);
}

export async function refundEscrow(
  travelerLud16: string, amountSats: number, listingName: string
): Promise<{ status: string }> {
  return sendToLightningAddress(travelerLud16, amountSats, `Ulendo refund: ${listingName}`);
}

export function formatSats(sats: number): string {
  return `${sats.toLocaleString()} sats`;
}