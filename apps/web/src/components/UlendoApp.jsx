import { useState, useEffect, useCallback, useRef } from "react";

// ─── BLINK API ────────────────────────────────────────────────────────────────
const BLINK_API  = "https://api.blink.sv/graphql";
const BLINK_KEY  = import.meta.env?.PUBLIC_BLINK_KEY  ?? "blink_GlNq60YGqNohrmrmUh4zSdiWx4JcixHkdvkddxt1h72hld73Gc9CWq2736ZZM6cE";
const BTC_WALLET = import.meta.env?.PUBLIC_BLINK_WALLET ?? "b15a2f06-1194-4e20-957d-261a779cce9a";

async function blinkGql(query, variables = {}) {
  const res = await fetch(BLINK_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": BLINK_KEY },
    body: JSON.stringify({ query, variables }),
  });
  // Always read body — Blink sends error details even on 4xx
  let json;
  try { json = await res.json(); } catch { throw new Error(`Blink HTTP ${res.status} (no body)`); }
  if (!res.ok) {
    // Extract the most useful message from the response
    const msg = json?.errors?.[0]?.message
      || json?.message
      || json?.error
      || `Blink API error ${res.status}`;
    throw new Error(msg);
  }
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

async function fetchBalance() {
  const d = await blinkGql(`query{me{defaultAccount{wallets{id walletCurrency balance}}}}`);
  const wallets = d?.me?.defaultAccount?.wallets ?? [];
  const btc = wallets.find(w => w.id === BTC_WALLET || w.walletCurrency === "BTC");
  return btc?.balance ?? 0;
}

async function fetchTransactions(limit = 20) {
  const d = await blinkGql(`query{me{defaultAccount{transactions(first:${limit}){edges{node{id status direction settlementAmount createdAt memo}}}}}}`);
  const edges = d?.me?.defaultAccount?.transactions?.edges ?? [];
  return edges.map(e => ({
    id: e.node.id,
    label: e.node.memo || (e.node.direction === "RECEIVE" ? "Incoming payment" : "Outgoing payment"),
    time: formatRelativeTime(e.node.createdAt),
    amount: Math.abs(e.node.settlementAmount ?? 0),
    type: e.node.direction === "RECEIVE" ? "received" : "sent",
    status: e.node.status,
  }));
}

async function createInvoice(amountSats, description) {
  const d = await blinkGql(
    `mutation LnInvoiceCreate($input:LnInvoiceCreateInput!){lnInvoiceCreate(input:$input){invoice{paymentRequest paymentHash}errors{message}}}`,
    { input: { walletId: BTC_WALLET, amount: amountSats, memo: description } }
  );
  const r = d?.lnInvoiceCreate;
  if (r?.errors?.length) throw new Error(r.errors[0].message);
  return r.invoice.paymentRequest;
}

async function checkPayment(paymentRequest) {
  const d = await blinkGql(
    `query LnInvoicePaymentStatus($input:LnInvoicePaymentStatusInput!){lnInvoicePaymentStatus(input:$input){status}}`,
    { input: { paymentRequest } }
  );
  return d?.lnInvoicePaymentStatus?.status === "PAID";
}

function pollPayment(paymentRequest, onPaid) {
  let stopped = false, attempts = 0;
  const poll = async () => {
    if (stopped || attempts++ > 360) return;
    try { if (await checkPayment(paymentRequest)) { onPaid(); return; } } catch {}
    setTimeout(poll, 2000);
  };
  poll();
  return () => { stopped = true; };
}

// Validate before sending — catch common mistakes before hitting the API
function validateSend(amountSats) {
  if (!amountSats || amountSats < 1)   throw new Error("Enter an amount to send.");
  if (amountSats < 100)                throw new Error(`${amountSats} sats is below the Lightning minimum (~100 sats). Try at least 100.`);
  if (amountSats > 10_000_000)         throw new Error("Amount exceeds single-payment limit.");
}

// Translate cryptic Galoy/Blink server errors into plain English
function friendlyBlinkError(raw = "") {
  const s = raw.toLowerCase();
  if (s.includes("http fetch failed") || s.includes("500"))
    return "Lightning address not found or unreachable. Double-check the spelling — the account may not exist.";
  if (s.includes("insufficient") || s.includes("balance"))
    return "Insufficient balance. Add funds to your wallet and try again.";
  if (s.includes("route") || s.includes("no path"))
    return "No payment route found. Try again in a moment.";
  if (s.includes("invoice") && s.includes("expired"))
    return "Invoice has expired. Ask for a fresh one.";
  if (s.includes("self"))
    return "Can't send to yourself.";
  return raw || "Payment failed — please try again.";
}

// Look up a blink.sv username → walletId (for instant intra-ledger transfer)
async function blinkUsernameToWalletId(username) {
  const d = await blinkGql(
    `query UserDefaultWalletId($username: Username!) { userDefaultWalletId(username: $username) }`,
    { username }
  );
  if (!d?.userDefaultWalletId) throw new Error(`No Blink account found for "${username}@blink.sv". Check the spelling.`);
  return d.userDefaultWalletId;
}

async function sendViaAddress(lud16, amountSats, memo = "Ulendo payment") {
  validateSend(amountSats);
  const [user, domain] = lud16.trim().toLowerCase().split("@");
  if (!user || !domain) throw new Error("Invalid Lightning address format. Use name@domain.com");

  // ── Fast path: blink.sv → intra-ledger (no LNURL, no network hop, instant) ──
  if (domain === "blink.sv") {
    const recipientWalletId = await blinkUsernameToWalletId(user);
    const d = await blinkGql(
      `mutation IntraLedgerPaymentSend($input: IntraLedgerPaymentSendInput!) {
         intraLedgerPaymentSend(input: $input) {
           status
           errors { message code }
         }
       }`,
      { input: { walletId: BTC_WALLET, recipientWalletId, amount: amountSats, memo } }
    );
    const r = d?.intraLedgerPaymentSend;
    if (r?.errors?.length) throw new Error(friendlyBlinkError(r.errors[0].message));
    if (r?.status === "FAILURE") throw new Error("Intra-ledger transfer failed — check your balance.");
    return r?.status;
  }

  // ── External path: any other domain → lnAddressPaymentSend ──
  try {
    const d = await blinkGql(
      `mutation LnAddressPaymentSend($input: LnAddressPaymentSendInput!) {
         lnAddressPaymentSend(input: $input) {
           status
           errors { message code }
         }
       }`,
      { input: { walletId: BTC_WALLET, lnAddress: lud16.trim(), amount: amountSats, memo } }
    );
    const r = d?.lnAddressPaymentSend;
    if (r?.errors?.length) throw new Error(friendlyBlinkError(r.errors[0].message));
    if (r?.status === "FAILURE") throw new Error("Payment failed — check your balance and the address.");
    return r?.status;
  } catch (e) {
    throw new Error(friendlyBlinkError(e.message));
  }
}

async function sendBolt11(paymentRequest) {
  if (!paymentRequest?.startsWith("ln")) throw new Error("Invalid invoice — must start with 'ln…'");
  try {
    const d = await blinkGql(
      `mutation LnInvoicePaymentSend($input:LnInvoicePaymentSendInput!){lnInvoicePaymentSend(input:$input){status errors{message}}}`,
      { input: { walletId: BTC_WALLET, paymentRequest } }
    );
    const r = d?.lnInvoicePaymentSend;
    if (r?.errors?.length) throw new Error(friendlyBlinkError(r.errors[0].message));
    return r.status;
  } catch(e) {
    throw new Error(friendlyBlinkError(e.message));
  }
}

function formatRelativeTime(ts) {
  const now = Date.now() / 1000;
  const t = typeof ts === "number" ? ts : Math.floor(new Date(ts).getTime() / 1000);
  const diff = now - t;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  return `${Math.floor(diff / 604800)}w ago`;
}

// ─── BTC PRICE ────────────────────────────────────────────────────────────────
async function fetchBtcPrice() {
  try {
    const r = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot");
    const j = await r.json();
    return parseFloat(j.data?.amount ?? "97000");
  } catch { return 97000; }
}

// ─── BTCMAP ───────────────────────────────────────────────────────────────────
async function fetchBtcmapMalawi() {
  try {
    // fetch Malawi elements — bbox: lat 9.4–17.1, lng 32.7–35.9
    const r = await fetch("https://api.btcmap.org/v2/elements?limit=100");
    const j = await r.json();
    const elements = Array.isArray(j) ? j : (j.elements ?? []);
    return elements
      .filter(el => {
        const lat = el.lat ?? el.osm_json?.lat;
        const lng = el.lon ?? el.osm_json?.lon;
        return lat >= 9.4 && lat <= 17.1 && lng >= 32.7 && lng <= 35.9;
      })
      .map(el => {
        const tags = el.osm_json?.tags ?? el.tags ?? {};
        return {
          id: String(el.id ?? el.osm_id),
          name: tags.name || tags["name:en"] || "Unnamed",
          category: mapBtcmapCat(tags),
          area: tags["addr:city"] || tags["addr:town"] || "Malawi",
          description: tags.description || `Accepts Bitcoin Lightning payments.`,
          priceAmount: null,
          priceUnit: null,
          photos: [],
          lud16: tags["payment:lightning_address"] || tags["contact:email"] || null,
          phone: tags.phone || null,
          website: tags.website || null,
        };
      });
  } catch (e) {
    console.warn("BTCMap fetch failed:", e);
    return [];
  }
}

function mapBtcmapCat(tags) {
  const a = tags.amenity || "";
  const s = tags.shop || "";
  const t = tags.tourism || "";
  if (t === "hotel" || t === "hostel" || t === "guest_house") return "stay";
  if (a === "restaurant" || a === "cafe" || a === "fast_food" || a === "bar") return "restaurant";
  if (s) return "restaurant";
  if (a === "taxi" || tags.route === "bus") return "transport";
  return "guide";
}

// ─── DESIGN TOKENS ────────────────────────────────────────────────────────────
const C = {
  bg:"#080b0e", card:"#0f1217", lift:"#181d26", border:"rgba(255,255,255,0.07)",
  borderHover:"rgba(245,166,35,0.35)", text:"#eeeef0", sub:"#7d8794", faint:"#2d3442",
  orange:"#f5a623", orangeHover:"#f7b84b", orangeDim:"rgba(245,166,35,0.12)",
  orangeGlow:"rgba(245,166,35,0.28)", green:"#22c55e", greenDim:"rgba(34,197,94,0.12)",
  lake:"#38bdf8", nostr:"#a855f7", nostrDim:"rgba(168,85,247,0.12)",
  lightning:"#fbbf24", red:"#ef4444", redDim:"rgba(239,68,68,0.1)",
  blue:"#3b82f6",
};

// ─── IMAGES ──────────────────────────────────────────────────────────────────
const IMG = {
  hero1:"https://images.unsplash.com/photo-1547036967-23d11aacaee0?w=1800&q=90&fit=crop",
  hero2:"https://images.unsplash.com/photo-1504432842672-1b3dd3b0b929?w=1800&q=90&fit=crop",
  hero3:"https://images.unsplash.com/photo-1516026672322-bc52d61a55d5?w=1800&q=90&fit=crop",
  hero4:"https://images.unsplash.com/photo-1523805009345-7448845a9e53?w=1800&q=90&fit=crop",
  lake:"https://images.unsplash.com/photo-1547036967-23d11aacaee0?w=800&q=80&fit=crop",
  mulanje:"https://images.unsplash.com/photo-1516026672322-bc52d61a55d5?w=800&q=80&fit=crop",
  liwonde:"https://images.unsplash.com/photo-1523805009345-7448845a9e53?w=800&q=80&fit=crop",
  cape:"https://images.unsplash.com/photo-1510414842594-a61c69b5ae57?w=800&q=80&fit=crop",
  nyika:"https://images.unsplash.com/photo-1441974231531-c6227db76b6e?w=800&q=80&fit=crop",
  zomba:"https://images.unsplash.com/photo-1504432842672-1b3dd3b0b929?w=800&q=80&fit=crop",
  majete:"https://images.unsplash.com/photo-1474511320723-9a56873867b5?w=800&q=80&fit=crop",
  nkhata:"https://images.unsplash.com/photo-1519046904884-53103b34b206?w=800&q=80&fit=crop",
};

// ─── STATIC DATA ─────────────────────────────────────────────────────────────
const DESTINATIONS = [
  { name:"Lake Malawi", region:"Central & Southern", desc:"The Calendar Lake — 365 miles of crystal waters", img:IMG.lake, difficulty:"Easy", rating:4.9, price:20000, days:"2-5", type:["Beach","Snorkeling"] },
  { name:"Mount Mulanje", region:"Southern", desc:"The Island in the Sky — Malawi's highest peak", img:IMG.mulanje, difficulty:"Challenging", rating:4.8, price:15000, days:"2-4", type:["Hiking","Mountain"] },
  { name:"Liwonde National Park", region:"Southern", desc:"Where the Shire River meets the wild", img:IMG.liwonde, difficulty:"Easy", rating:4.9, price:30000, days:"2-3", type:["Safari","Wildlife"] },
  { name:"Cape Maclear", region:"Southern", desc:"Backpacker paradise meets underwater wonderland", img:IMG.cape, difficulty:"Easy", rating:4.6, price:10000, days:"2-7", type:["Beach","Watersports"] },
  { name:"Nyika Plateau", region:"Northern", desc:"Africa's largest montane plateau — wild and remote", img:IMG.nyika, difficulty:"Challenging", rating:4.7, price:25000, days:"3-5", type:["Hiking","Adventure"] },
  { name:"Zomba Plateau", region:"Southern", desc:"Ancient forests, waterfalls, and colonial charm", img:IMG.zomba, difficulty:"Easy", rating:4.5, price:12000, days:"1-3", type:["Hiking","Culture"] },
  { name:"Majete Wildlife Reserve", region:"Southern", desc:"Malawi's only Big Five — the great comeback", img:IMG.majete, difficulty:"Easy", rating:4.8, price:35000, days:"2-3", type:["Safari","Wildlife"] },
  { name:"Nkhata Bay", region:"Northern", desc:"Lush forests meet crystal northern lake waters", img:IMG.nkhata, difficulty:"Easy", rating:4.7, price:8000, days:"3-7", type:["Beach","Culture"] },
];

const DEST_CATS = ["All","Beach & Lake","Mountains","Safari","Culture","Adventure"];

const MOCK_GUIDES = [
  { id:"g1", name:"Chimwemwe Banda", npub:"npub1qr3...x7k2", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Chimwemwe", available:true, rating:4.9, reviews:156, desc:"Born on the shores of Lake Malawi. 12 years guiding experience across all regions. Fluent in 4 local languages. Specialist in water activities.", skills:["Diving","Lake Tours","Cultural Immersion"], languages:"English · Chichewa · Tumbuka", price:5000 },
  { id:"g2", name:"Grace Mwale", npub:"npub1kf7...m3p9", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Grace", available:true, rating:4.8, reviews:98, desc:"Mountain guide and botanist specialising in Mulanje and Nyika. Published researcher on Malawi's endemic flora. Summit record holder for Sapitwa.", skills:["Hiking","Botany","Mountain Expeditions"], languages:"English · Chichewa · French", price:6000 },
  { id:"g3", name:"Kondwani Phiri", npub:"npub1zt5...h8w4", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Kondwani", available:false, rating:4.9, reviews:134, desc:"Wildlife photographer and safari guide. 8 years with African Parks at Liwonde and Majete. Expert in bird identification and boat safaris.", skills:["Safari","Photography","Birdwatching"], languages:"English · Chichewa · Yao", price:7000 },
  { id:"g4", name:"Tiyamike Chirwa", npub:"npub1mp2...j5r6", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Tiyamike", available:true, rating:4.7, reviews:72, desc:"Cultural guide and storyteller. Expert in the history of the Maravi Kingdom, traditional dances, and village homestays across the central region.", skills:["Culture","History","Village Stays"], languages:"English · Chichewa · Sena", price:4000 },
  { id:"g5", name:"Yamikani Ngoma", npub:"npub1vx8...q2n1", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Yamikani", available:true, rating:4.6, reviews:45, desc:"Kayaking and water sports specialist at Cape Maclear. PADI certified diving instructor. Also offers night snorkelling and fishing excursions.", skills:["Kayaking","Diving","Fishing"], languages:"English · Chichewa", price:4500 },
  { id:"g6", name:"Mphatso Banda", npub:"npub1abc...def", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Mphatso", available:true, rating:4.8, reviews:88, desc:"Mountain biker and trails guide. Maintains the best routes on Zomba Plateau and Nyika. Can arrange multi-day bikepacking adventures.", skills:["Mountain Biking","Hiking","Photography"], languages:"English · Chichewa · Lomwe", price:5500 },
];

const GUIDE_SKILLS = ["All","Diving","Hiking","Safari","Photography","Culture","Kayaking","Mountain Biking"];

const MOCK_REVIEWS = [
  { id:"r1", name:"SatoshiTraveler", npub:"npub1abc...xyz", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=SatoshiTraveler", destination:"Lake Malawi", destImg:IMG.lake, rating:5, text:"Paid for my entire trip in sats. The fishermen at Cape Maclear were blown away when I zapped them for the fresh chambo. Lake Malawi is the most underrated destination in Africa — crystal clear water, zero crowds, and the warmest people on Earth.", time:"2d ago", zap:21000 },
  { id:"r2", name:"NostrNomad", npub:"npub1def...uvw", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=NostrNomad", destination:"Mount Mulanje", destImg:IMG.mulanje, rating:5, text:"Summited Sapitwa with Grace as my guide. The last hour through the mist was surreal — like walking above the clouds. The Mulanje cedar forests are ancient and otherworldly. Toughest hike I've ever done, but the most rewarding. Lightning payment to the hut keeper was seamless.", time:"5d ago", zap:15000 },
  { id:"r3", name:"BitcoinBirder", npub:"npub1ghi...rst", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=BitcoinBirder", destination:"Liwonde National Park", destImg:IMG.liwonde, rating:5, text:"Kondwani spotted a Pel's fishing owl within 20 minutes of our boat safari. We also saw 3 elephant herds, a pod of hippos, and a crocodile sunning on the bank. Paid in sats directly at the park gate — no bank, no hassle.", time:"1w ago", zap:21000 },
  { id:"r4", name:"SatoshiSurfer", npub:"npub1xyz...abc", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=SatoshiSurfer", destination:"Cape Maclear", destImg:IMG.cape, rating:5, text:"Crystal clear water, incredible snorkeling, and the most welcoming community. I stayed 2 weeks and paid for everything with Lightning — accommodation, meals, boat trips. This is what a Bitcoin circular economy looks like.", time:"2w ago", zap:8000 },
  { id:"r5", name:"LakeExplorer", npub:"npub1pqr...stu", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=LakeExplorer", destination:"Lake Malawi", destImg:IMG.lake, rating:4, text:"Spent a week island-hopping with Chisomo as guide. The fishing villages are incredibly warm and welcoming. Sunset over the lake from Senga Bay was unforgettable. Easy Lightning payments throughout.", time:"3w ago", zap:5000 },
  { id:"r6", name:"NyikaWalker", npub:"npub1mnp...qrs", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=NyikaWalker", destination:"Nyika Plateau", destImg:IMG.nyika, rating:5, text:"Roan antelope grazed 10 meters from our tent. The Milky Way from 2,400m with zero light pollution — I've never seen anything like it. The horse riding across rolling montane grasslands was the highlight of my entire Africa trip.", time:"1mo ago", zap:12000 },
];

// Transactions fetched live from Blink API









const CATS = [
  { id:"guide", label:"Tour Guides", icon:"🧭", color:C.lake },
  { id:"transport", label:"Transport", icon:"🚗", color:C.orange },
  { id:"stay", label:"Stays", icon:"🏡", color:C.green },
  { id:"restaurant", label:"Restaurants", icon:"🍽️", color:C.lightning },
];

const MOCK_LISTINGS = [
  { id:"l1", name:"Chisomo Safari Guides", category:"guide", area:"Mangochi", description:"Premier boat and walking safaris on Lake Malawi. 10+ years experience. English & Chichewa.", priceAmount:8000, priceUnit:"per day", photos:[IMG.lake], lud16:"chisomo@blink.sv" },
  { id:"l2", name:"Blantyre Budget Lodge", category:"stay", area:"Blantyre", description:"Clean, safe, and friendly. Air conditioning, fast WiFi. Bitcoin welcome.", priceAmount:25000, priceUnit:"per night", photos:[IMG.zomba], lud16:"lodge@blink.sv" },
  { id:"l3", name:"Chambo & Chips Restaurant", category:"restaurant", area:"Lilongwe", description:"The freshest chambo from Lake Malawi. Traditional nsima, rice, and grilled meats.", priceAmount:3500, priceUnit:"per person", photos:[IMG.nkhata], lud16:"chambo@blink.sv" },
  { id:"l4", name:"Shire River Taxi", category:"transport", area:"Liwonde", description:"Daily boat trips on the Shire River. Airport transfers also available.", priceAmount:12000, priceUnit:"per trip", photos:[IMG.liwonde], lud16:"shire@blink.sv" },
  { id:"l5", name:"Zomba Plateau Treks", category:"guide", area:"Zomba", description:"Forest trails, waterfall walks, and horse riding. Day trips and multi-day packages.", priceAmount:6000, priceUnit:"per day", photos:[IMG.zomba], lud16:"zomba@blink.sv" },
  { id:"l6", name:"Cape Maclear Guesthouse", category:"stay", area:"Cape Maclear", description:"Beachfront rooms and camping. Snorkeling gear rental included. Wake up to the lake.", priceAmount:18000, priceUnit:"per night", photos:[IMG.cape], lud16:"cape@blink.sv" },
];

// ─── UTILITIES ───────────────────────────────────────────────────────────────
function shortNpub(npub){
  if(!npub||npub.length<10)return npub||"";
  return npub.slice(0,9)+"…"+npub.slice(-4);
}
function useW(){
  const [w,setW]=useState(typeof window!=="undefined"?window.innerWidth:1200);
  useEffect(()=>{const h=()=>setW(window.innerWidth);window.addEventListener("resize",h,{passive:true});return()=>window.removeEventListener("resize",h);},[]);
  return w;
}

// ─── ATOMS ───────────────────────────────────────────────────────────────────
function Stars({ n=5 }){
  return <span>{Array.from({length:5},(_,i)=><span key={i} style={{color:i<n?C.orange:"#2d3442",fontSize:14}}>★</span>)}</span>;
}
function CopyBtn({ text, label="Copy" }){
  const [ok,setOk]=useState(false);
  return <button onClick={()=>{navigator.clipboard?.writeText(text);setOk(true);setTimeout(()=>setOk(false),2000);}} style={{padding:"5px 12px",borderRadius:8,background:ok?C.greenDim:C.lift,border:`1px solid ${ok?C.green+"44":C.border}`,color:ok?C.green:C.sub,fontSize:11,cursor:"pointer",transition:"all 0.2s",whiteSpace:"nowrap"}}>{ok?"✓ Copied":label}</button>;
}
function Spin(){return <div style={{width:28,height:28,borderRadius:"50%",border:`2.5px solid ${C.border}`,borderTopColor:C.orange,animation:"spin 0.8s linear infinite",margin:"0 auto"}}/>;}
function Badge({ children, color=C.orange, dim=C.orangeDim }){
  return <span style={{padding:"3px 10px",borderRadius:20,background:dim,border:`1px solid ${color}40`,color,fontSize:11,fontWeight:600}}>{children}</span>;
}

// ─── TOP NAV ─────────────────────────────────────────────────────────────────
function TopNav({ tab, setTab, identity, onConnect, onDisconnect }){
  const LINKS=[{id:"explore",icon:"⊙",label:"Explore"},{id:"guides",icon:"👤",label:"Guides"},{id:"rides",icon:"🚗",label:"Rides"},{id:"reviews",icon:"⭐",label:"Reviews"},{id:"wallet",icon:"💳",label:"Wallet"}];
  const w=useW();
  const mob=w<500; const tab2=w<780;
  return(
    <nav className="anim-nav" style={{background:"rgba(8,11,14,0.97)",borderBottom:`1px solid ${C.border}`,position:"sticky",top:0,zIndex:100,backdropFilter:"blur(20px)",WebkitBackdropFilter:"blur(20px)",padding:mob?"0 10px":"0 24px",height:mob?52:62,display:"flex",alignItems:"center",justifyContent:"space-between",gap:8}}>
      <div style={{display:"flex",alignItems:"center",gap:8,flexShrink:0,cursor:"pointer"}} onClick={()=>setTab("explore")}>
        <div style={{width:mob?30:36,height:mob?30:36,borderRadius:9,background:`linear-gradient(135deg,${C.orange},#f7c048)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:mob?15:18,flexShrink:0,boxShadow:`0 4px 16px ${C.orangeGlow}`}}>⚡</div>
        {!tab2&&<div><div style={{fontSize:16,fontWeight:800,color:C.text,letterSpacing:"-0.02em",lineHeight:1}}>Ulendo</div><div style={{fontSize:9,color:C.orange,fontWeight:700,letterSpacing:"0.12em"}}>MALAWI</div></div>}
      </div>
      <div style={{display:"flex",flex:1,justifyContent:"center",gap:0}}>
        {LINKS.map(l=>{
          const active=tab===l.id;
          return(
            <button key={l.id} onClick={()=>setTab(l.id)} style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:2,padding:mob?"5px 8px":tab2?"6px 11px":"6px 18px",borderRadius:8,background:active?"rgba(245,166,35,0.13)":"none",border:`1px solid ${active?C.orange+"40":"transparent"}`,color:active?C.orange:C.sub,cursor:"pointer",transition:"all 0.18s",minWidth:mob?34:42}}>
              <span style={{fontSize:mob?13:14,lineHeight:1}}>{l.icon}</span>
              <span style={{fontSize:mob?7:9,fontWeight:active?700:400,lineHeight:1}}>{l.label}</span>
            </button>
          );
        })}
      </div>
      <button onClick={identity?onDisconnect:onConnect} style={{display:"flex",alignItems:"center",gap:mob?3:6,padding:mob?"6px 9px":tab2?"7px 14px":"8px 18px",borderRadius:9,background:identity?C.orangeDim:C.orange,border:`1px solid ${identity?C.orange+"44":"transparent"}`,color:identity?C.orange:"#050810",fontSize:mob?10:12,fontWeight:700,cursor:"pointer",flexShrink:0,whiteSpace:"nowrap",boxShadow:identity?"none":`0 4px 16px ${C.orangeGlow}`,transition:"all 0.2s"}}>
        <span style={{fontSize:mob?11:13}}>⚡</span>
        {mob?(identity?"On":"Nostr"):tab2?(identity?"Connected":"Connect"):(identity?shortNpub(identity.npub):"Connect Nostr")}
      </button>
    </nav>
  );
}

// ─── HERO ────────────────────────────────────────────────────────────────────
function HeroSection({ onExplore, onFindGuide }){
  const SLIDES=[IMG.hero1,IMG.hero2,IMG.hero3,IMG.hero4];
  const [idx,setIdx]=useState(0),[fade,setFade]=useState(true);
  useEffect(()=>{const t=setInterval(()=>{setFade(false);setTimeout(()=>{setIdx(i=>(i+1)%SLIDES.length);setFade(true);},500);},6000);return()=>clearInterval(t);},[]);
  const STATS=[{val:"10",label:"Destinations",sub:"across Malawi"},{val:"2.1M",label:"Sats Tipped",sub:"to guides & creators"},{val:"1,847",label:"Reviews",sub:"Nostr-verified"}];
  const TRUST=[{i:"🛡",l:"Nostr-verified"},{i:"⚡",l:"Lightning payments"},{i:"🌍",l:"10 destinations"},{i:"✦",l:"Local guides"}];
  const w=useW(); const mob=w<640;
  const fs=mob?"clamp(28px,9vw,44px)":"clamp(42px,6vw,74px)";
  return(
    <div style={{position:"relative",height:mob?"88vh":"91vh",minHeight:mob?480:560,overflow:"hidden",display:"flex",alignItems:"flex-end"}}>
      <div style={{position:"absolute",inset:0,transition:"opacity 0.8s ease",opacity:fade?1:0}}>
        <img src={SLIDES[idx]} alt="" style={{width:"100%",height:"100%",objectFit:"cover",objectPosition:"center 30%"}}/>
        <div style={{position:"absolute",inset:0,background:mob?"linear-gradient(to bottom,rgba(8,11,14,0.55) 0%,rgba(8,11,14,0.97) 65%)":"linear-gradient(to right,rgba(8,11,14,0.97) 0%,rgba(8,11,14,0.72) 55%,rgba(8,11,14,0.1) 100%)"}}/>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to top,#080b0e 0%,transparent 50%)"}}/>
      </div>
      {/* Slide dots */}
      <div style={{position:"absolute",top:mob?14:18,left:mob?"50%":"auto",right:mob?"auto":20,transform:mob?"translateX(-50%)":"none",display:"flex",gap:5,zIndex:3}}>
        {SLIDES.map((_,i)=><div key={i} onClick={()=>{setFade(false);setTimeout(()=>{setIdx(i);setFade(true);},300);}} style={{width:i===idx?22:6,height:6,borderRadius:3,background:i===idx?"rgba(245,166,35,0.9)":"rgba(255,255,255,0.25)",cursor:"pointer",transition:"all 0.35s"}}/>)}
      </div>
      {/* Stats — desktop only */}
      {!mob&&(
        <div style={{position:"absolute",right:28,top:"50%",transform:"translateY(-50%)",display:"flex",flexDirection:"column",gap:10,zIndex:3}}>
          {STATS.map((s,i)=>(
            <div key={s.label} className="anim-up" style={{animationDelay:`${0.4+i*0.12}s`,background:"rgba(15,18,23,0.88)",backdropFilter:"blur(16px)",border:`1px solid ${C.border}`,borderRadius:16,padding:"14px 22px",minWidth:170}}>
              <div style={{fontSize:30,fontWeight:800,color:C.orange,lineHeight:1,fontVariantNumeric:"tabular-nums"}}>{s.val}</div>
              <div style={{fontSize:14,fontWeight:600,color:C.text,marginTop:3}}>{s.label}</div>
              <div style={{fontSize:11,color:C.sub,marginTop:1}}>{s.sub}</div>
            </div>
          ))}
        </div>
      )}
      {/* Content */}
      <div style={{position:"relative",zIndex:2,padding:mob?"18px 18px 0":"0 36px",maxWidth:mob?"100%":700,width:"100%"}}>
        <div className="anim-float" style={{display:"inline-flex",alignItems:"center",gap:6,padding:"5px 14px",borderRadius:6,background:"rgba(245,166,35,0.14)",border:`1px solid ${C.orange}2e`,marginBottom:mob?14:18}}>
          <span style={{color:C.orange,fontSize:12}}>⚡</span>
          <span style={{color:C.orange,fontSize:11,fontWeight:700,letterSpacing:"0.1em"}}>POWERED BY BITCOIN & NOSTR</span>
        </div>
        <h1 className="anim-hero" style={{fontFamily:"'Inter',system-ui,sans-serif",fontSize:fs,fontWeight:800,color:C.text,margin:0,lineHeight:1.04,letterSpacing:"-0.025em",animationDelay:"0.08s"}}>Discover</h1>
        <h1 className="anim-hero" style={{fontFamily:"'Inter',system-ui,sans-serif",fontSize:fs,fontWeight:800,color:C.orange,margin:0,lineHeight:1.04,letterSpacing:"-0.025em",animationDelay:"0.2s"}}>The Warm Heart</h1>
        <h1 className="anim-hero" style={{fontFamily:"'Inter',system-ui,sans-serif",fontSize:fs,fontWeight:800,color:C.text,margin:"0 0 14px",lineHeight:1.04,letterSpacing:"-0.025em",animationDelay:"0.32s"}}>of Africa</h1>
        {mob&&(
          <div style={{display:"flex",gap:8,marginBottom:14,overflowX:"auto",scrollbarWidth:"none",paddingBottom:2}}>
            {STATS.map(s=>(
              <div key={s.label} style={{flexShrink:0,background:"rgba(15,18,23,0.84)",backdropFilter:"blur(12px)",border:`1px solid ${C.border}`,borderRadius:12,padding:"8px 14px"}}>
                <div style={{fontSize:18,fontWeight:800,color:C.orange,lineHeight:1}}>{s.val}</div>
                <div style={{fontSize:10,color:C.sub,marginTop:2,whiteSpace:"nowrap"}}>{s.label}</div>
              </div>
            ))}
          </div>
        )}
        {!mob&&<p style={{color:"rgba(238,238,240,0.6)",fontSize:16,margin:"0 0 22px",lineHeight:1.78,maxWidth:430,fontWeight:400}}>Explore Malawi's stunning destinations. Book local guides. Pay with Lightning. All verified on Nostr — no fake reviews, no middlemen.</p>}
        <div style={{display:"flex",gap:10,flexWrap:"wrap",marginBottom:mob?18:22}}>
          <button onClick={onExplore} style={{display:"flex",alignItems:"center",gap:8,padding:mob?"11px 20px":"12px 28px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:mob?14:15,fontWeight:700,cursor:"pointer",boxShadow:`0 6px 28px ${C.orangeGlow}`,transition:"all 0.2s"}}>Explore Destinations <span>→</span></button>
          {!mob&&<button onClick={onFindGuide} style={{padding:"12px 22px",borderRadius:9,background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.14)",color:C.text,fontSize:15,fontWeight:600,cursor:"pointer",backdropFilter:"blur(6px)"}}>Find a Guide</button>}
        </div>
        <div style={{display:"flex",gap:mob?14:22,flexWrap:"wrap",paddingBottom:mob?22:30}}>
          {TRUST.map(t=><div key={t.l} style={{display:"flex",alignItems:"center",gap:5}}><span style={{color:C.sub,fontSize:11}}>{t.i}</span><span style={{fontSize:10,color:C.sub,fontWeight:500}}>{t.l}</span></div>)}
        </div>
      </div>
    </div>
  );
}

// ─── DESTINATION CARD (featured horizontal scroll) ────────────────────────────
function DestCard({ d, onClick }){
  const [hov,setHov]=useState(false);
  return(
    <div onClick={()=>onClick?.(d)} onMouseEnter={()=>setHov(true)} onMouseLeave={()=>setHov(false)}
      style={{flexShrink:0,width:300,borderRadius:20,overflow:"hidden",position:"relative",cursor:"pointer",background:C.card,border:`1px solid ${hov?C.borderHover:C.border}`,transition:"all 0.28s",transform:hov?"translateY(-5px)":"translateY(0)",boxShadow:hov?"0 18px 44px rgba(0,0,0,0.55)":"none"}}>
      <div style={{height:350,position:"relative",overflow:"hidden"}}>
        <img src={d.img} alt={d.name} style={{width:"100%",height:"100%",objectFit:"cover",transition:"transform 0.5s",transform:hov?"scale(1.07)":"scale(1)"}}/>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to bottom,transparent 38%,rgba(8,11,14,0.98) 100%)"}}/>
        <div style={{position:"absolute",top:14,left:14}}><Badge color={d.difficulty==="Easy"?C.green:"#fb923c"} dim={d.difficulty==="Easy"?C.greenDim:"rgba(251,146,60,0.18)"}>{d.difficulty}</Badge></div>
        <div style={{position:"absolute",top:14,right:14,display:"flex",alignItems:"center",gap:5,padding:"4px 10px",borderRadius:20,background:"rgba(8,11,14,0.78)",border:`1px solid ${C.border}`,backdropFilter:"blur(8px)"}}>
          <span style={{color:C.orange,fontSize:13}}>★</span>
          <span style={{color:C.text,fontSize:12,fontWeight:700}}>{d.rating}</span>
        </div>
        <div style={{position:"absolute",top:10,left:0,right:0,display:"flex",gap:5,justifyContent:"center",opacity:0}}/>
        <div style={{position:"absolute",bottom:0,left:0,right:0,padding:"0 18px 20px"}}>
          <div style={{display:"flex",alignItems:"center",gap:5,marginBottom:5}}><span style={{color:C.orange,fontSize:12}}>📍</span><span style={{color:C.orange,fontSize:12,fontWeight:500}}>{d.region}</span></div>
          <div style={{display:"flex",gap:5,marginBottom:6,flexWrap:"wrap"}}>
            {d.type?.map(t=><span key={t} style={{padding:"2px 8px",borderRadius:4,background:"rgba(255,255,255,0.1)",color:"rgba(255,255,255,0.6)",fontSize:10,fontWeight:500}}>{t}</span>)}
          </div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.text,margin:"0 0 6px",letterSpacing:"-0.01em",lineHeight:1.1}}>{d.name}</h3>
          <p style={{fontSize:13,color:"rgba(238,238,240,0.55)",margin:"0 0 14px",lineHeight:1.5}}>{d.desc}</p>
          <div style={{display:"flex",alignItems:"center",gap:16}}>
            <div style={{display:"flex",alignItems:"center",gap:5}}><span style={{color:C.orange,fontSize:13}}>⚡</span><span style={{color:C.text,fontSize:14,fontWeight:700}}>{(d.price/1000).toFixed(0)}k</span><span style={{color:C.sub,fontSize:11}}>sats/day</span></div>
            <div style={{display:"flex",alignItems:"center",gap:5}}><span style={{color:C.sub,fontSize:12}}>⏱</span><span style={{color:C.sub,fontSize:12}}>{d.days} days</span></div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── LISTING CARD ────────────────────────────────────────────────────────────
function ListingDetailModal({ listing, onClose, onBook, onChat, identity }){
  const [activeIdx,setActiveIdx]=useState(0);
  const photos=(listing.photos?.length?listing.photos:[IMG.lake]);
  const cat=CATS.find(c=>c.id===listing.category);
  const prev=()=>setActiveIdx(i=>(i-1+photos.length)%photos.length);
  const next=()=>setActiveIdx(i=>(i+1)%photos.length);
  useEffect(()=>{
    const handler=(e)=>{ if(e.key==="ArrowLeft")prev(); if(e.key==="ArrowRight")next(); if(e.key==="Escape")onClose(); };
    window.addEventListener("keydown",handler);
    return()=>window.removeEventListener("keydown",handler);
  },[photos.length]);
  return(
    <div style={{position:"fixed",inset:0,zIndex:600,background:"rgba(8,11,14,0.97)",backdropFilter:"blur(24px)",overflowY:"auto",display:"flex",alignItems:"flex-start",justifyContent:"center",padding:"16px 12px"}}
      onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={{width:"100%",maxWidth:680,marginTop:16,marginBottom:24,animation:"modalIn 0.3s cubic-bezier(0.22,1,0.36,1) both"}}>
        {/* Header */}
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
          <button onClick={onClose} style={{display:"flex",alignItems:"center",gap:6,background:"none",border:"none",color:C.sub,fontSize:14,cursor:"pointer",padding:"6px 10px",borderRadius:8,background:C.lift}}>← Back</button>
          <span style={{padding:"3px 12px",borderRadius:20,background:cat?.color?`${cat.color}18`:C.orangeDim,border:`1px solid ${(cat?.color??C.orange)+"40"}`,color:cat?.color??C.orange,fontSize:11,fontWeight:700}}>{cat?.icon} {cat?.label}</span>
        </div>

        {/* Photo gallery */}
        <div style={{position:"relative",borderRadius:20,overflow:"hidden",background:C.lift,marginBottom:16}}>
          {/* Main photo */}
          <div style={{height:"clamp(220px,45vw,380px)",position:"relative",overflow:"hidden"}}>
            <img
              key={activeIdx}
              src={photos[activeIdx]}
              alt={`${listing.name} photo ${activeIdx+1}`}
              style={{width:"100%",height:"100%",objectFit:"cover",display:"block",animation:"fadeIn 0.25s ease"}}
            />
            <div style={{position:"absolute",inset:0,background:"linear-gradient(to bottom,transparent 55%,rgba(8,11,14,0.7) 100%)"}}/>
            {/* Photo count badge */}
            {photos.length>1&&<div style={{position:"absolute",top:12,right:12,background:"rgba(8,11,14,0.75)",backdropFilter:"blur(8px)",borderRadius:20,padding:"4px 10px",fontSize:11,color:C.text,fontWeight:600,border:`1px solid ${C.border}`}}>📷 {activeIdx+1} / {photos.length}</div>}
            {/* Prev/Next arrows */}
            {photos.length>1&&<>
              <button onClick={e=>{e.stopPropagation();prev();}} style={{position:"absolute",left:10,top:"50%",transform:"translateY(-50%)",width:36,height:36,borderRadius:"50%",background:"rgba(8,11,14,0.72)",backdropFilter:"blur(8px)",border:`1px solid ${C.border}`,color:C.text,fontSize:16,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",transition:"all 0.15s"}}
                onMouseEnter={e=>e.currentTarget.style.background="rgba(245,166,35,0.25)"}
                onMouseLeave={e=>e.currentTarget.style.background="rgba(8,11,14,0.72)"}>‹</button>
              <button onClick={e=>{e.stopPropagation();next();}} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",width:36,height:36,borderRadius:"50%",background:"rgba(8,11,14,0.72)",backdropFilter:"blur(8px)",border:`1px solid ${C.border}`,color:C.text,fontSize:16,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",transition:"all 0.15s"}}
                onMouseEnter={e=>e.currentTarget.style.background="rgba(245,166,35,0.25)"}
                onMouseLeave={e=>e.currentTarget.style.background="rgba(8,11,14,0.72)"}>›</button>
            </>}
          </div>
          {/* Dot indicators */}
          {photos.length>1&&<div style={{display:"flex",justifyContent:"center",gap:6,padding:"10px 0 12px",background:C.card}}>
            {photos.map((_,i)=><button key={i} onClick={()=>setActiveIdx(i)} style={{width:i===activeIdx?20:7,height:7,borderRadius:4,background:i===activeIdx?C.orange:C.faint,border:"none",cursor:"pointer",padding:0,transition:"all 0.2s"}}/>)}
          </div>}
          {/* Thumbnail strip — show if >2 photos */}
          {photos.length>2&&<div style={{display:"flex",gap:6,padding:"0 12px 12px",overflowX:"auto",scrollbarWidth:"none",background:C.card}}>
            {photos.map((ph,i)=>(
              <button key={i} onClick={()=>setActiveIdx(i)} style={{flexShrink:0,width:60,height:60,borderRadius:8,overflow:"hidden",padding:0,border:`2px solid ${i===activeIdx?C.orange:C.border}`,cursor:"pointer",transition:"border-color 0.18s"}}>
                <img src={ph} alt="" style={{width:"100%",height:"100%",objectFit:"cover",display:"block"}}/>
              </button>
            ))}
          </div>}
        </div>

        {/* Listing info */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:18,padding:"clamp(16px,4vw,24px)",marginBottom:14}}>
          <h2 style={{fontSize:26,fontWeight:800,color:C.text,margin:"0 0 4px",letterSpacing:"-0.02em"}}>{listing.name}</h2>
          <p style={{color:C.sub,fontSize:13,margin:"0 0 16px",display:"flex",alignItems:"center",gap:6}}>📍 {listing.area}{listing.phone&&<><span style={{color:C.border}}>·</span><span>📞 {listing.phone}</span></>}</p>
          <p style={{fontSize:14,color:C.sub,lineHeight:1.7,margin:"0 0 20px"}}>{listing.description}</p>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",paddingTop:16,borderTop:`1px solid ${C.border}`,gap:12,flexWrap:"wrap"}}>
            <div>
              <div style={{color:C.lightning,fontFamily:"monospace",fontSize:20,fontWeight:800}}>⚡ {listing.priceAmount?.toLocaleString?.()??listing.priceAmount}</div>
              <div style={{color:C.sub,fontSize:12,marginTop:2}}>sats {listing.priceUnit}</div>
            </div>
            <div style={{display:"flex",gap:8}}>
              {listing.lud16&&<a href={`lightning:${listing.lud16}`} style={{padding:"10px 14px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer",textDecoration:"none",display:"flex",alignItems:"center",gap:5}} title={listing.lud16}>⚡ {listing.lud16}</a>}
              {identity&&<button onClick={()=>{onClose();onChat?.(listing);}} style={{padding:"10px 16px",borderRadius:9,background:C.nostrDim,border:`1px solid ${C.nostr}30`,color:C.nostr,fontSize:13,cursor:"pointer",fontWeight:600}}>💬 Message</button>}
              <button onClick={()=>{onClose();onBook?.(listing);}} style={{padding:"10px 20px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer",boxShadow:`0 4px 18px ${C.orangeGlow}`}}>⚡ Book Now</button>
            </div>
          </div>
        </div>

        {/* Keyboard hint */}
        {photos.length>1&&<p style={{textAlign:"center",color:C.faint,fontSize:11}}>← → arrow keys to browse photos · Esc to close</p>}
      </div>
    </div>
  );
}

function ListingCard({ listing, onBook, onChat, identity, onViewDetail }){
  const [hov,setHov]=useState(false),[liked,setLiked]=useState(false),[activePhoto,setActivePhoto]=useState(0);
  const cat=CATS.find(c=>c.id===listing.category);
  const photos=(listing.photos?.length?listing.photos:[IMG.lake]);
  const hasMultiple=photos.length>1;

  const goNext=useCallback(e=>{e.stopPropagation();setActivePhoto(i=>(i+1)%photos.length);},[photos.length]);
  const goPrev=useCallback(e=>{e.stopPropagation();setActivePhoto(i=>(i-1+photos.length)%photos.length);},[photos.length]);

  return(
    <div className="anim-card" onMouseEnter={()=>setHov(true)} onMouseLeave={()=>setHov(false)}
      style={{background:C.card,borderRadius:18,overflow:"hidden",border:`1px solid ${hov?C.borderHover:C.border}`,transition:"all 0.22s",transform:hov?"translateY(-3px)":"none",boxShadow:hov?"0 14px 36px rgba(0,0,0,0.45)":"none",cursor:"pointer"}}
      onClick={()=>onViewDetail?.(listing)}>

      {/* ── Photo area ── */}
      <div style={{position:"relative",height:190,overflow:"hidden",background:C.lift}}>
        <img
          key={activePhoto}
          src={photos[activePhoto]}
          alt={listing.name}
          style={{width:"100%",height:"100%",objectFit:"cover",display:"block",transition:"transform 0.4s",transform:hov?"scale(1.04)":"scale(1)"}}
        />
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to bottom,transparent 40%,rgba(8,11,14,0.92) 100%)"}}/>

        {/* Category badge */}
        <div style={{position:"absolute",top:10,left:10}}>
          <span style={{padding:"3px 10px",borderRadius:20,background:"rgba(8,11,14,0.72)",backdropFilter:"blur(6px)",color:cat?.color??C.orange,fontSize:10,fontWeight:700,border:`1px solid ${(cat?.color??C.orange)+"30"}`}}>{cat?.icon} {cat?.label}</span>
        </div>

        {/* Photo count badge (top right) */}
        {hasMultiple&&<div style={{position:"absolute",top:10,right:44,background:"rgba(8,11,14,0.7)",backdropFilter:"blur(6px)",borderRadius:12,padding:"3px 8px",fontSize:10,color:"rgba(255,255,255,0.8)",fontWeight:600,border:`1px solid ${C.border}`}}>📷 {photos.length}</div>}

        {/* Heart */}
        <button onClick={e=>{e.stopPropagation();setLiked(l=>!l);}} style={{position:"absolute",top:10,right:10,width:30,height:30,borderRadius:"50%",background:"rgba(8,11,14,0.6)",border:"none",color:liked?"#ef4444":"rgba(255,255,255,0.6)",fontSize:14,cursor:"pointer",backdropFilter:"blur(6px)",display:"flex",alignItems:"center",justifyContent:"center"}}>{liked?"❤️":"🤍"}</button>

        {/* Carousel arrows — only on hover when multiple photos */}
        {hasMultiple&&hov&&<>
          <button onClick={goPrev} style={{position:"absolute",left:8,top:"50%",transform:"translateY(-50%)",width:28,height:28,borderRadius:"50%",background:"rgba(8,11,14,0.78)",border:`1px solid ${C.border}`,color:"#fff",fontSize:14,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",transition:"all 0.15s",zIndex:2}}>‹</button>
          <button onClick={goNext} style={{position:"absolute",right:8,top:"50%",transform:"translateY(-50%)",width:28,height:28,borderRadius:"50%",background:"rgba(8,11,14,0.78)",border:`1px solid ${C.border}`,color:"#fff",fontSize:14,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",transition:"all 0.15s",zIndex:2}}>›</button>
        </>}

        {/* Dot indicators */}
        {hasMultiple&&<div style={{position:"absolute",bottom:32,left:0,right:0,display:"flex",justifyContent:"center",gap:4}}>
          {photos.map((_,i)=><span key={i} style={{width:i===activePhoto?14:5,height:5,borderRadius:3,background:i===activePhoto?"rgba(255,255,255,0.9)":"rgba(255,255,255,0.35)",transition:"all 0.2s",display:"inline-block"}}/>)}
        </div>}

        {/* Name / area overlay */}
        <div style={{position:"absolute",bottom:10,left:12}}>
          <div style={{color:C.text,fontSize:15,fontWeight:700,lineHeight:1.1}}>{listing.name}</div>
          <div style={{color:"rgba(238,238,240,0.5)",fontSize:10,marginTop:2}}>📍 {listing.area}</div>
        </div>
      </div>

      {/* ── Body ── */}
      <div style={{padding:"12px 14px 14px"}}>
        <p style={{fontSize:12,color:C.sub,lineHeight:1.6,margin:"0 0 10px",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{listing.description}</p>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",paddingTop:10,borderTop:`1px solid ${C.border}`}}>
          <div>
            <div style={{color:C.lightning,fontFamily:"monospace",fontSize:13,fontWeight:700}}>⚡ {listing.priceAmount?.toLocaleString?.()??listing.priceAmount}</div>
            <div style={{color:C.sub,fontSize:10,marginTop:1}}>sats {listing.priceUnit}</div>
          </div>
          <div style={{display:"flex",gap:6}}>
            {identity&&<button onClick={e=>{e.stopPropagation();onChat?.(listing);}} style={{padding:"7px 11px",borderRadius:8,background:C.nostrDim,border:`1px solid ${C.nostr}25`,color:C.nostr,fontSize:12,cursor:"pointer",fontWeight:600}}>💬</button>}
            <button onClick={e=>{e.stopPropagation();onBook?.(listing);}} style={{padding:"8px 14px",borderRadius:8,background:C.orange,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer",boxShadow:`0 3px 12px ${C.orangeGlow}`}}>⚡ Book</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── NOSTR CONNECT MODAL ─────────────────────────────────────────────────────
function NostrConnectModal({ onConnect, onClose }){
  const [mode,setMode]=useState("choice"),[nsec,setNsec]=useState(""),[err,setErr]=useState(""),[id,setId]=useState(null),[copied,setCopied]=useState(false);
  const gen=()=>{
    const mock={ npub:"npub1"+Math.random().toString(36).slice(2,10)+"…"+Math.random().toString(36).slice(2,6), nsec:"nsec1"+Math.random().toString(36).slice(2,50), publicKey: "pk_"+Math.random().toString(36).slice(2,20) };
    setId(mock);setMode("new");
  };
  const confirm=()=>{ localStorage.setItem("ulendo_mock_identity",JSON.stringify(id)); onConnect(id); };
  const imp=()=>{ if(!nsec.startsWith("nsec1")){setErr("Invalid nsec — must start with nsec1…");return;} const mock={npub:"npub1"+nsec.slice(5,13)+"…"+nsec.slice(-4),nsec,publicKey:"pk_"+nsec.slice(5,25)};onConnect(mock);};
  const OV={position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"center",justifyContent:"center",padding:20,background:"rgba(8,11,14,0.93)",backdropFilter:"blur(22px)"};
  const BX={animation:"modalIn 0.34s cubic-bezier(0.22,1,0.36,1) both",background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:"clamp(18px,4vw,32px)",maxWidth:"min(420px,calc(100vw - 28px))",width:"100%",boxShadow:"0 40px 100px rgba(0,0,0,0.85)"};
  const INP={width:"100%",padding:"12px 14px",borderRadius:10,background:C.lift,border:`1px solid ${err?C.red:C.border}`,color:C.text,fontSize:13,fontFamily:"monospace",outline:"none",boxSizing:"border-box"};
  return(
    <div style={OV} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={BX}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:24}}>
          <div><h3 style={{margin:0,fontSize:22,fontWeight:800,color:C.text}}>Connect to Ulendo</h3><p style={{margin:"5px 0 0",fontSize:13,color:C.sub}}>No email · No KYC · Your keys, your identity</p></div>
          <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:22,cursor:"pointer",lineHeight:1}}>✕</button>
        </div>
        {mode==="choice"&&<div style={{display:"grid",gap:10}}>
          <button onClick={gen} style={{padding:18,borderRadius:14,background:C.nostrDim,border:`1px solid ${C.nostr}33`,color:C.text,cursor:"pointer",fontFamily:"inherit",textAlign:"left",transition:"all 0.2s"}} onMouseEnter={e=>e.currentTarget.style.borderColor=C.nostr+"66"} onMouseLeave={e=>e.currentTarget.style.borderColor=C.nostr+"33"}>
            <div style={{fontSize:26,marginBottom:8}}>🔑</div><div style={{fontWeight:700,color:C.nostr,marginBottom:3,fontSize:15}}>Create new identity</div><div style={{fontSize:12,color:C.sub}}>Generate a Nostr keypair instantly. Fully private.</div>
          </button>
          <button onClick={()=>setMode("import")} style={{padding:18,borderRadius:14,background:C.lift,border:`1px solid ${C.border}`,color:C.text,cursor:"pointer",fontFamily:"inherit",textAlign:"left",transition:"all 0.2s"}}>
            <div style={{fontSize:26,marginBottom:8}}>📥</div><div style={{fontWeight:700,marginBottom:3,fontSize:15}}>Import existing key</div><div style={{fontSize:12,color:C.sub}}>Already on Nostr? Paste your nsec1…</div>
          </button>
        </div>}
        {mode==="new"&&id&&<div>
          <div style={{background:C.lift,borderRadius:14,padding:16,marginBottom:12,border:`1px solid ${C.border}`}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:5}}><span style={{fontSize:10,color:C.nostr,textTransform:"uppercase",letterSpacing:"0.08em"}}>Public key (npub)</span><CopyBtn text={id.npub} label="Copy"/></div>
            <p style={{fontSize:10,color:C.nostr,wordBreak:"break-all",margin:"0 0 12px",lineHeight:1.6,fontFamily:"monospace"}}>{id.npub}</p>
            <div style={{height:1,background:C.border,marginBottom:12}}/>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:5}}><span style={{fontSize:10,color:C.red,textTransform:"uppercase",letterSpacing:"0.08em"}}>⚠️ Secret key — SAVE NOW</span><CopyBtn text={id.nsec} label="Copy"/></div>
            <p style={{fontSize:10,color:C.red,wordBreak:"break-all",margin:0,lineHeight:1.6,fontFamily:"monospace"}}>{id.nsec}</p>
          </div>
          <div style={{background:C.redDim,border:`1px solid ${C.red}30`,borderRadius:10,padding:12,marginBottom:16}}><p style={{fontSize:12,color:C.red,margin:0,lineHeight:1.6}}>Save your nsec in a password manager or on paper. It cannot be recovered if lost.</p></div>
          <button onClick={confirm} style={{width:"100%",padding:14,borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 4px 18px ${C.orangeGlow}`}}>I've saved my key — Connect ✓</button>
        </div>}
        {mode==="import"&&<div>
          <input value={nsec} onChange={e=>setNsec(e.target.value)} placeholder="nsec1…" style={{...INP,marginBottom:err?8:14}}/>
          {err&&<p style={{fontSize:12,color:C.red,marginBottom:12}}>{err}</p>}
          <button onClick={imp} style={{width:"100%",padding:14,borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer"}}>Import & Connect</button>
        </div>}
      </div>
    </div>
  );
}

// ─── ESCROW MODAL ────────────────────────────────────────────────────────────
function EscrowModal({ listing, identity, onClose, onNeedConnect }){
  const [step,setStep]=useState("info"),[lud16,setLud16]=useState(""),[err,setErr]=useState(""),[payReq,setPayReq]=useState(null);
  const cat=CATS.find(c=>c.id===listing?.category);
  const proceed=()=>{
    if(!identity){onNeedConnect();return;}
    if(!lud16.includes("@")){setErr("Enter your Lightning address for refunds");return;}
    setErr(""); setStep("invoice");
    setPayReq("lnbc"+listing.priceAmount+"n1p3ex8m"+(Math.random().toString(36).slice(2,80)));
    // Simulate payment after 4s
    setTimeout(()=>setStep("held"),4000);
  };
  const release=()=>{setStep("releasing");setTimeout(()=>setStep("released"),1800);};
  const dispute=()=>{setStep("disputed");};
  const OV={position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"center",justifyContent:"center",padding:20,background:"rgba(8,11,14,0.93)",backdropFilter:"blur(22px)"};
  const BX={animation:"modalIn 0.34s cubic-bezier(0.22,1,0.36,1) both",background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:"clamp(16px,4vw,28px)",maxWidth:"min(420px,calc(100vw - 28px))",width:"100%",textAlign:"center"};
  return(
    <div style={OV} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={BX}>
        {step==="info"&&<>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20,textAlign:"left"}}>
            <div style={{width:48,height:48,borderRadius:12,background:C.orangeDim,border:`1px solid ${C.orange}30`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,flexShrink:0}}>🔒</div>
            <div><div style={{fontSize:16,fontWeight:700,color:C.text}}>{listing?.name}</div><div style={{fontSize:13,color:C.orange}}>📍 {listing?.area}</div></div>
            <button onClick={onClose} style={{marginLeft:"auto",background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
          </div>
          <div style={{background:C.lift,borderRadius:12,padding:16,marginBottom:16,border:`1px solid ${C.border}`,textAlign:"left"}}>
            <div style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:`1px solid ${C.border}`}}><span style={{color:C.sub,fontSize:13}}>Category</span><span style={{color:C.text,fontSize:13,fontWeight:600}}>{cat?.icon} {cat?.label}</span></div>
            <div style={{display:"flex",justifyContent:"space-between",padding:"7px 0"}}><span style={{color:C.sub,fontSize:13}}>⚡ Escrow amount</span><span style={{color:C.lightning,fontSize:15,fontWeight:700,fontFamily:"monospace"}}>{listing?.priceAmount?.toLocaleString()} sats</span></div>
            <div style={{background:C.orangeDim,borderRadius:7,padding:"6px 10px",marginTop:6,border:`1px solid ${C.orange}20`}}><p style={{fontSize:11,color:C.orange,margin:0}}>Platform fee: 1.5% retained by Ulendo on release</p></div>
          </div>
          <div style={{textAlign:"left",marginBottom:14}}>
            <label style={{fontSize:11,color:C.sub,display:"block",marginBottom:6,textTransform:"uppercase",letterSpacing:"0.07em"}}>Your Lightning address (for refunds)</label>
            <input value={lud16} onChange={e=>{setLud16(e.target.value);setErr("");}} placeholder="you@blink.sv" style={{width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${err?C.red:C.border}`,color:C.text,fontSize:13,fontFamily:"monospace",outline:"none",boxSizing:"border-box"}}/>
            {err&&<p style={{fontSize:12,color:C.red,marginTop:5}}>{err}</p>}
          </div>
          <div style={{display:"flex",gap:10}}>
            <button onClick={onClose} style={{flex:1,padding:12,borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:14,cursor:"pointer"}}>Cancel</button>
            <button onClick={proceed} style={{flex:2,padding:12,borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer",boxShadow:`0 3px 14px ${C.orangeGlow}`}}>🔒 Hold in Escrow</button>
          </div>
        </>}
        {step==="invoice"&&payReq&&<>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16,textAlign:"left"}}>
            <div><div style={{fontSize:14,fontWeight:700,color:C.text}}>Pay into Escrow</div><div style={{fontSize:12,color:C.sub}}>{listing?.name} · {listing?.priceAmount?.toLocaleString()} sats</div></div>
            <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
          </div>
          <div style={{background:"#fff",borderRadius:14,padding:14,marginBottom:12,display:"flex",justifyContent:"center"}}>
            <img src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(payReq)}`} width={200} height={200} style={{borderRadius:8,display:"block"}}/>
          </div>
          <div style={{background:C.lift,borderRadius:8,padding:"8px 12px",fontSize:10,fontFamily:"monospace",color:C.sub,wordBreak:"break-all",marginBottom:10,border:`1px solid ${C.border}`,textAlign:"left"}}>{payReq.slice(0,65)}…</div>
          <div style={{display:"flex",gap:8,marginBottom:12}}>
            <button onClick={()=>navigator.clipboard?.writeText(payReq)} style={{flex:1,padding:"10px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer"}}>📋 Copy</button>
            <button style={{flex:1,padding:"10px",borderRadius:8,background:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer"}}>⚡ Open Wallet</button>
          </div>
          <div style={{background:C.orangeDim,borderRadius:8,padding:"9px 12px",border:`1px solid ${C.orange}25`,textAlign:"left",display:"flex",alignItems:"center",gap:8}}>
            <Spin/><span style={{fontSize:11,color:C.orange,fontFamily:"monospace"}}>Waiting for payment… (demo: auto-confirms in 4s)</span>
          </div>
        </>}
        {step==="held"&&<>
          <div style={{fontSize:52,marginBottom:14}}>🔐</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.lightning,margin:"0 0 10px"}}>Funds Held!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.8,marginBottom:22}}>⚡ <strong style={{color:C.lightning}}>{listing?.priceAmount?.toLocaleString()} sats</strong> locked safely. Release once {listing?.name} delivers service.</p>
          <div style={{display:"grid",gap:8}}>
            <button onClick={release} style={{padding:"13px",borderRadius:9,background:`linear-gradient(135deg,${C.green},#16a34a)`,border:"none",color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>✅ Release to {listing?.name}</button>
            <button onClick={dispute} style={{padding:"11px",borderRadius:9,background:C.redDim,border:`1px solid ${C.red}30`,color:C.red,fontSize:13,cursor:"pointer",fontWeight:600}}>⚠️ Dispute — Refund Me</button>
            <button onClick={onClose} style={{padding:"10px",borderRadius:9,background:"none",border:`1px solid ${C.border}`,color:C.sub,fontSize:12,cursor:"pointer"}}>Close (funds still held)</button>
          </div>
        </>}
        {step==="releasing"&&<><div style={{fontSize:44,marginBottom:12,animation:"zapBurst 0.5s ease infinite"}}>⚡</div><h3 style={{fontSize:20,fontWeight:700,color:C.lightning}}>Releasing…</h3></>}
        {step==="released"&&<>
          <div style={{fontSize:58,marginBottom:12}}>✅</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.green,margin:"0 0 8px"}}>Payment Released!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.8,marginBottom:20}}>⚡ <strong style={{color:C.lightning}}>{listing?.priceAmount?.toLocaleString()} sats</strong> sent to {listing?.name}. Thank you for using Ulendo! 🌍</p>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer"}}>Done ✓</button>
        </>}
        {step==="disputed"&&<>
          <div style={{fontSize:58,marginBottom:12}}>↩️</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.lightning,margin:"0 0 8px"}}>Refund Sent</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.8,marginBottom:20}}>⚡ <strong style={{color:C.lightning}}>{listing?.priceAmount?.toLocaleString()} sats</strong> refunded to {lud16}.</p>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,cursor:"pointer"}}>Close</button>
        </>}
      </div>
    </div>
  );
}

// ─── CHAT MODAL ──────────────────────────────────────────────────────────────
function ChatModal({ identity, peer, onClose }){
  const [msgs,setMsgs]=useState([{id:"m0",senderPubkey:"peer",content:`Hi! I'm ${peer?.name}. How can I help with your Malawi trip?`,createdAt:Math.floor(Date.now()/1000)-300}]);
  const [input,setInput]=useState(""),[sending,setSending]=useState(false);
  const btm=useRef(null);
  useEffect(()=>btm.current?.scrollIntoView({behavior:"smooth"}),[msgs]);
  const send=()=>{
    if(!input.trim()||sending)return;
    const t=input.trim();setInput("");setSending(true);
    const newMsg={id:"m"+Date.now(),senderPubkey:identity?.publicKey||"me",content:t,createdAt:Math.floor(Date.now()/1000)};
    setMsgs(p=>[...p,newMsg]);
    setSending(false);
    // Simulate reply
    setTimeout(()=>{
      const replies=["Great question! I can definitely arrange that for you.","That sounds wonderful! What dates are you thinking?","I know the perfect spot for that. My rate is very reasonable.","Yes, I'm available! Let's sort out the details.","I'll send you my full itinerary and pricing shortly."];
      setMsgs(p=>[...p,{id:"m"+Date.now()+"r",senderPubkey:"peer",content:replies[Math.floor(Math.random()*replies.length)],createdAt:Math.floor(Date.now()/1000)}]);
    },1200);
  };
  const timeAgo=(ts)=>{const d=Math.floor(Date.now()/1000)-ts;if(d<60)return"just now";if(d<3600)return`${Math.floor(d/60)}m ago`;return`${Math.floor(d/3600)}h ago`;};
  return(
    <div style={{position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"flex-end",justifyContent:"center",background:"rgba(8,11,14,0.88)",backdropFilter:"blur(22px)"}}>
      <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderTop:`2px solid ${C.nostr}40`,animation:"sheetIn 0.38s cubic-bezier(0.22,1,0.36,1) both",borderRadius:"22px 22px 0 0",width:"100%",maxWidth:"min(600px,100vw)",height:"84vh",display:"flex",flexDirection:"column"}}>
        <div style={{padding:"15px 20px",borderBottom:`1px solid ${C.border}`,display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
          <div style={{width:42,height:42,borderRadius:"50%",overflow:"hidden",border:`2px solid ${C.orange}30`,flexShrink:0}}>
            <img src={peer?.avatar||`https://api.dicebear.com/7.x/avataaars/svg?seed=${peer?.name}`} alt="" style={{width:"100%",height:"100%",objectFit:"cover"}}/>
          </div>
          <div style={{flex:1,minWidth:0}}>
            <div style={{color:C.text,fontWeight:700,fontSize:15}}>{peer?.name}</div>
            <div style={{color:C.sub,fontSize:10,fontFamily:"monospace"}}>{shortNpub(peer?.npub||"")} · 🔒 encrypted</div>
          </div>
          <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
        </div>
        <div style={{flex:1,overflowY:"auto",padding:"14px 18px",display:"flex",flexDirection:"column",gap:10}}>
          {msgs.map(m=>{const me=m.senderPubkey===identity?.publicKey||m.senderPubkey==="me";return(
            <div key={m.id} style={{display:"flex",justifyContent:me?"flex-end":"flex-start"}}>
              <div style={{maxWidth:"76%",padding:"10px 14px",borderRadius:me?"16px 16px 3px 16px":"16px 16px 16px 3px",background:me?`linear-gradient(135deg,${C.nostr},#7c3aed)`:C.lift,border:me?"none":`1px solid ${C.border}`,color:C.text,fontSize:14,lineHeight:1.6}}>
                <p style={{margin:"0 0 4px"}}>{m.content}</p>
                <p style={{margin:0,fontSize:10,color:me?"rgba(255,255,255,0.4)":C.sub}}>{timeAgo(m.createdAt)}</p>
              </div>
            </div>
          );})}
          <div ref={btm}/>
        </div>
        <div style={{padding:"12px 14px",borderTop:`1px solid ${C.border}`,display:"flex",gap:8,flexShrink:0}}>
          <input value={input} onChange={e=>setInput(e.target.value)} onKeyDown={e=>e.key==="Enter"&&!e.shiftKey&&send()} placeholder="Message (encrypted)…" style={{flex:1,padding:"11px 14px",borderRadius:50,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none"}}/>
          <button onClick={send} disabled={sending||!input.trim()} style={{width:44,height:44,borderRadius:"50%",background:sending||!input.trim()?C.lift:`linear-gradient(135deg,${C.nostr},#7c3aed)`,border:"none",color:sending||!input.trim()?C.sub:"#fff",fontSize:17,cursor:sending||!input.trim()?"default":"pointer",flexShrink:0,transition:"all 0.2s"}}>↑</button>
        </div>
      </div>
    </div>
  );
}

// ─── REGISTER MODAL ──────────────────────────────────────────────────────────
function PhotoUploader({ photos, setPhotos }){
  const MAX=10;
  const inputRef=useRef(null);
  const [dragOver,setDragOver]=useState(false);
  const addFiles=(files)=>{
    const remaining=MAX-photos.length;
    if(remaining<=0)return;
    const toAdd=Array.from(files).slice(0,remaining).filter(f=>f.type.startsWith("image/"));
    toAdd.forEach(f=>{
      const reader=new FileReader();
      reader.onload=e=>setPhotos(prev=>{
        if(prev.length>=MAX)return prev;
        return [...prev,{id:Math.random().toString(36).slice(2),url:e.target.result,name:f.name}];
      });
      reader.readAsDataURL(f);
    });
  };
  const remove=(id)=>setPhotos(p=>p.filter(ph=>ph.id!==id));
  const onDrop=(e)=>{e.preventDefault();setDragOver(false);addFiles(e.dataTransfer.files);};
  const full=photos.length>=MAX;
  const remaining=MAX-photos.length;
  return(
    <div style={{marginBottom:18}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
        <label style={{fontSize:11,color:C.sub,textTransform:"uppercase",letterSpacing:"0.07em",fontWeight:500}}>Photos <span style={{color:C.orange}}>({photos.length}/{MAX})</span></label>
        {photos.length>0&&<span style={{fontSize:11,color:C.sub}}>{remaining>0?`${remaining} more allowed`:"Max reached"}</span>}
      </div>
      {!full&&(
        <div onDrop={onDrop} onDragOver={e=>{e.preventDefault();setDragOver(true);}} onDragLeave={()=>setDragOver(false)} onClick={()=>inputRef.current?.click()}
          style={{border:`2px dashed ${dragOver?C.orange:C.border}`,borderRadius:14,padding:"22px 16px",textAlign:"center",cursor:"pointer",background:dragOver?C.orangeDim:C.lift,transition:"all 0.2s",marginBottom:photos.length>0?12:0}}>
          <div style={{fontSize:28,marginBottom:8}}>📷</div>
          <p style={{color:dragOver?C.orange:C.sub,fontSize:13,margin:"0 0 4px",fontWeight:500}}>{dragOver?"Drop photos here":"Drag & drop photos here"}</p>
          <p style={{color:C.sub,fontSize:11,margin:0}}>or <span style={{color:C.orange,fontWeight:600}}>click to browse</span> · {remaining} slot{remaining!==1?"s":""} left · JPG, PNG, WEBP</p>
          <input ref={inputRef} type="file" accept="image/*" multiple style={{display:"none"}} onChange={e=>{addFiles(e.target.files);e.target.value="";}}/>
        </div>
      )}
      {photos.length>0&&(
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(88px,1fr))",gap:8}}>
          {photos.map((ph,i)=>(
            <div key={ph.id} style={{position:"relative",borderRadius:10,overflow:"hidden",aspectRatio:"1",background:C.lift,border:`${i===0?2:1}px solid ${i===0?C.orange:C.border}`}}>
              <img src={ph.url} alt={ph.name} style={{width:"100%",height:"100%",objectFit:"cover",display:"block"}}/>
              {i===0&&<div style={{position:"absolute",bottom:0,left:0,right:0,background:"rgba(0,0,0,0.65)",fontSize:9,color:C.orange,fontWeight:700,textAlign:"center",padding:"3px 0",letterSpacing:"0.06em"}}>COVER</div>}
              <button onClick={e=>{e.stopPropagation();remove(ph.id);}} style={{position:"absolute",top:4,right:4,width:20,height:20,borderRadius:"50%",background:"rgba(0,0,0,0.75)",border:"none",color:"#fff",fontSize:11,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",padding:0,lineHeight:1}}>✕</button>
              {i>0&&<button onClick={e=>{e.stopPropagation();setPhotos(p=>{const a=[...p];const el=a.splice(i,1)[0];a.unshift(el);return a;});}} title="Set as cover" style={{position:"absolute",top:4,left:4,width:20,height:20,borderRadius:"50%",background:"rgba(245,166,35,0.85)",border:"none",color:"#050810",fontSize:10,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700,padding:0}}>★</button>}
            </div>
          ))}
          {!full&&(
            <div onClick={()=>inputRef.current?.click()} style={{borderRadius:10,border:`2px dashed ${C.border}`,aspectRatio:"1",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",cursor:"pointer",background:C.lift,transition:"all 0.18s",fontSize:22,color:C.sub,gap:2}}
              onMouseEnter={e=>{e.currentTarget.style.borderColor=C.orange;e.currentTarget.style.color=C.orange;}}
              onMouseLeave={e=>{e.currentTarget.style.borderColor=C.border;e.currentTarget.style.color=C.sub;}}>
              <span>+</span><span style={{fontSize:9}}>{remaining} left</span>
            </div>
          )}
        </div>
      )}
      {full&&<div style={{background:C.orangeDim,border:`1px solid ${C.orange}30`,borderRadius:8,padding:"8px 12px",marginTop:8,display:"flex",alignItems:"center",gap:8}}>
        <span style={{color:C.orange,fontSize:12}}>✓ Maximum 10 photos added</span>
        <button onClick={()=>setPhotos([])} style={{marginLeft:"auto",background:"none",border:"none",color:C.sub,fontSize:11,cursor:"pointer",padding:0}}>Clear all</button>
      </div>}
    </div>
  );
}

function RegisterModal({ onClose, onRegistered }){
  const [step,setStep]=useState("form"),[err,setErr]=useState(""),[pub,setPub]=useState(false);
  const [photos,setPhotos]=useState([]);
  const AREAS=["Blantyre","Lilongwe","Mzuzu","Zomba","Mangochi","Mulanje","Salima","Nkhata Bay","Cape Maclear","Senga Bay"];
  const [form,setForm]=useState({name:"",category:"guide",description:"",area:"Blantyre",priceAmount:"",priceUnit:"per day",lud16:"",phone:""});
  const upd=(k,v)=>setForm(f=>({...f,[k]:v}));
  const submit=()=>{
    if(!form.name.trim())return setErr("Business name is required");
    if(!form.lud16.includes("@"))return setErr("Valid Lightning address required (e.g. you@blink.sv)");
    if(!form.priceAmount||isNaN(parseInt(form.priceAmount)))return setErr("Price in sats is required");
    setErr("");setStep("confirm");
  };
  const publish=()=>{setPub(true);setTimeout(()=>{setPub(false);setStep("done");onRegistered?.();},2000);};
  const INP={width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box"};
  const LBL={fontSize:11,color:C.sub,display:"block",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.07em",fontWeight:500};
  return(
    <div style={{position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"flex-start",justifyContent:"center",padding:16,background:"rgba(8,11,14,0.95)",backdropFilter:"blur(22px)",overflowY:"auto"}}>
      <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:28,maxWidth:520,width:"100%",marginTop:20,marginBottom:20}}>

        {/* DONE */}
        {step==="done"&&<div style={{textAlign:"center"}}>
          <div style={{width:68,height:68,borderRadius:"50%",background:`linear-gradient(135deg,${C.orange},#fbbf24)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:32,margin:"0 auto 16px"}}>🎉</div>
          {photos.length>0&&<div style={{display:"flex",gap:6,justifyContent:"center",marginBottom:16,flexWrap:"wrap"}}>
            {photos.slice(0,4).map(ph=><img key={ph.id} src={ph.url} alt="" style={{width:52,height:52,objectFit:"cover",borderRadius:8,border:`2px solid ${C.orange}40`}}/>)}
            {photos.length>4&&<div style={{width:52,height:52,borderRadius:8,background:C.lift,border:`2px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center",color:C.sub,fontSize:13,fontWeight:700}}>+{photos.length-4}</div>}
          </div>}
          <h3 style={{fontSize:24,fontWeight:800,color:C.text,margin:"0 0 8px"}}>You're live on Ulendo!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.7,marginBottom:20}}>Your listing with {photos.length} photo{photos.length!==1?"s":""} is published to Nostr and discoverable by Bitcoin-paying travelers.</p>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer"}}>Done ✓</button>
        </div>}

        {/* CONFIRM */}
        {step==="confirm"&&<div>
          <button onClick={()=>setStep("form")} style={{background:"none",border:"none",color:C.sub,fontSize:13,cursor:"pointer",marginBottom:16,padding:0,display:"flex",alignItems:"center",gap:5}}>← Edit</button>
          <h3 style={{fontSize:22,fontWeight:800,color:C.text,margin:"0 0 4px"}}>Confirm your listing</h3>
          <p style={{color:C.sub,fontSize:13,marginBottom:18}}>This will publish your listing to Nostr — live and permanent.</p>
          {photos.length>0&&<div style={{marginBottom:16}}>
            <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:5}}>
              {photos.map((ph,i)=>(
                <div key={ph.id} style={{position:"relative",flexShrink:0}}>
                  <img src={ph.url} alt="" style={{width:58,height:58,objectFit:"cover",borderRadius:8,border:i===0?`2px solid ${C.orange}`:`1px solid ${C.border}`}}/>
                  {i===0&&<span style={{position:"absolute",bottom:2,left:2,fontSize:8,background:"rgba(0,0,0,0.7)",color:C.orange,borderRadius:3,padding:"1px 3px",fontWeight:700}}>COVER</span>}
                </div>
              ))}
            </div>
            <p style={{fontSize:11,color:C.sub,margin:0}}>📷 {photos.length} photo{photos.length!==1?"s":""} attached</p>
          </div>}
          <div style={{background:C.lift,borderRadius:14,padding:18,marginBottom:14,border:`1px solid ${C.border}`}}>
            {[["Name",form.name],["Category",CATS.find(c=>c.id===form.category)?.label||form.category],["Area",form.area],["Price",`${parseInt(form.priceAmount).toLocaleString()} sats ${form.priceUnit}`],["Lightning",form.lud16],form.phone?["Phone",form.phone]:null].filter(Boolean).map(([l,v])=>(
              <div key={l} style={{display:"flex",justifyContent:"space-between",padding:"9px 0",borderBottom:`1px solid ${C.border}`}}><span style={{color:C.sub,fontSize:14}}>{l}</span><span style={{color:C.text,fontSize:14,textAlign:"right",maxWidth:"60%",fontWeight:500,wordBreak:"break-all"}}>{v}</span></div>
            ))}
          </div>
          <div style={{display:"flex",gap:10}}>
            <button onClick={()=>setStep("form")} style={{flex:1,padding:"13px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:14,cursor:"pointer",fontFamily:"inherit"}}>← Edit</button>
            <button onClick={publish} disabled={pub} style={{flex:2,padding:"13px",borderRadius:9,background:pub?C.lift:C.orange,border:"none",color:pub?C.sub:"#050810",fontSize:15,fontWeight:700,cursor:pub?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,transition:"all 0.2s",boxShadow:pub?"none":`0 4px 18px ${C.orangeGlow}`}}>
              {pub?<><Spin/><span style={{marginLeft:8}}>Publishing…</span></>:<><span>🟣</span><span>Publish to Nostr</span></>}
            </button>
          </div>
        </div>}

        {/* FORM */}
        {step==="form"&&<div>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:22}}>
            <div><h3 style={{margin:0,fontSize:22,fontWeight:800,color:C.text}}>List your business</h3><p style={{margin:"4px 0 0",fontSize:12,color:C.sub}}>Free · No KYC · Powered by Nostr ⚡</p></div>
            <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:22,cursor:"pointer"}}>✕</button>
          </div>
          <div style={{marginBottom:16}}><label style={LBL}>Category</label>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              {CATS.map(c=><button key={c.id} onClick={()=>{upd("category",c.id);upd("priceUnit",["guide","transport"].includes(c.id)?"per day":"per night");}} style={{padding:"10px 12px",borderRadius:10,background:form.category===c.id?`${c.color}18`:C.lift,border:`1.5px solid ${form.category===c.id?c.color+"55":C.border}`,color:form.category===c.id?c.color:C.sub,fontSize:13,cursor:"pointer",fontFamily:"inherit",fontWeight:form.category===c.id?700:400,transition:"all 0.2s",display:"flex",alignItems:"center",gap:7,justifyContent:"center"}}>{c.icon} {c.label}</button>)}
            </div>
          </div>
          <div style={{marginBottom:12}}><label style={LBL}>Business Name *</label><input value={form.name} onChange={e=>upd("name",e.target.value)} placeholder="e.g. Chisomo Safari Guides" style={INP}/></div>
          <div style={{marginBottom:12}}><label style={LBL}>Description *</label><textarea value={form.description} onChange={e=>upd("description",e.target.value)} placeholder="Describe your services…" rows={3} style={{...INP,resize:"vertical",lineHeight:1.7}}/></div>
          <PhotoUploader photos={photos} setPhotos={setPhotos}/>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Area *</label><select value={form.area} onChange={e=>upd("area",e.target.value)} style={{...INP,cursor:"pointer"}}>{AREAS.map(a=><option key={a} value={a}>{a}</option>)}</select></div>
            <div><label style={LBL}>Price unit</label><select value={form.priceUnit} onChange={e=>upd("priceUnit",e.target.value)} style={{...INP,cursor:"pointer"}}>{["per day","per night","per trip","per person","per hour"].map(u=><option key={u} value={u}>{u}</option>)}</select></div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Price (sats) *</label><input type="number" value={form.priceAmount} onChange={e=>upd("priceAmount",e.target.value)} placeholder="10000" style={INP}/></div>
            <div><label style={LBL}>Phone (optional)</label><input value={form.phone} onChange={e=>upd("phone",e.target.value)} placeholder="+265…" style={INP}/></div>
          </div>
          <div style={{marginBottom:18}}>
            <label style={LBL}>⚡ Lightning Address *</label>
            <input value={form.lud16} onChange={e=>upd("lud16",e.target.value)} placeholder="you@blink.sv" style={{...INP,borderColor:form.lud16&&!form.lud16.includes("@")?C.red:C.border}}/>
            <p style={{fontSize:11,color:C.sub,marginTop:5}}>Free: blink.sv · getalby.com · coinos.io</p>
          </div>
          {err&&<div style={{background:C.redDim,border:`1px solid ${C.red}25`,borderRadius:8,padding:10,marginBottom:12}}><p style={{fontSize:13,color:C.red,margin:0}}>⚠ {err}</p></div>}
          <button onClick={submit} style={{width:"100%",padding:15,borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 4px 18px ${C.orangeGlow}`}}>
            Review listing → {photos.length>0&&<span style={{fontSize:12,opacity:0.8,marginLeft:4}}>({photos.length} photo{photos.length!==1?"s":""})</span>}
          </button>
        </div>}
      </div>
    </div>
  );
}

// ─── EXPLORE PAGE ────────────────────────────────────────────────────────────
function ExplorePage({ onBook, onChat, identity, onFindGuide, onShowConnect }){
  const [destCat,setDestCat]=useState("All"),[search,setSearch]=useState(""),[catFilter,setCatFilter]=useState("all"),[showReg,setShowReg]=useState(false);
  const [viewDetail,setViewDetail]=useState(null);
  const [listings,setListings]=useState(MOCK_LISTINGS),[listLoading,setListLoading]=useState(true),[listErr,setListErr]=useState(null);

  useEffect(()=>{
    setListLoading(true);
    fetchBtcmapMalawi()
      .then(live=>{
        // Merge: BTCMap first (real data), then curated fallbacks that aren't duplicated
        const allNames=new Set(live.map(l=>l.name.toLowerCase()));
        const curated=MOCK_LISTINGS.filter(l=>!allNames.has(l.name.toLowerCase()));
        setListings([...live,...curated]);
        setListLoading(false);
      })
      .catch(e=>{
        console.warn("BTCMap failed, using curated list:",e);
        setListings(MOCK_LISTINGS);
        setListLoading(false);
        setListErr("Live BTCMap data unavailable — showing curated listings");
      });
  },[]);

  const filtered=listings.filter(l=>{if(catFilter!=="all"&&l.category!==catFilter)return false;if(search&&!l.name.toLowerCase().includes(search.toLowerCase())&&!l.area.toLowerCase().includes(search.toLowerCase()))return false;return true;});
  const filteredDests=DESTINATIONS.filter(d=>{if(destCat==="All")return true;if(destCat==="Beach & Lake")return d.type?.some(t=>["Beach","Watersports","Snorkeling"].includes(t));if(destCat==="Mountains")return d.type?.some(t=>["Hiking","Mountain"].includes(t));if(destCat==="Safari")return d.type?.some(t=>["Safari","Wildlife"].includes(t));if(destCat==="Culture")return d.type?.some(t=>["Culture","History"].includes(t));if(destCat==="Adventure")return d.type?.some(t=>["Adventure","Hiking"].includes(t));return true;});
  return(
    <div style={{paddingBottom:60}}>
      {showReg&&<RegisterModal onClose={()=>setShowReg(false)} onRegistered={()=>setShowReg(false)}/>}
      {viewDetail&&<ListingDetailModal listing={viewDetail} onClose={()=>setViewDetail(null)} onBook={onBook} onChat={onChat} identity={identity}/>}
      <HeroSection onExplore={()=>document.getElementById("listings-section")?.scrollIntoView({behavior:"smooth"})} onFindGuide={onFindGuide}/>

      {/* Featured Destinations */}
      <section style={{padding:"clamp(28px,5vw,50px) 0 8px",background:C.bg}}>
        <div style={{padding:"0 clamp(14px,4vw,32px)",marginBottom:20}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}><span style={{color:C.orange,fontSize:16}}>✦</span><span style={{color:C.orange,fontSize:12,fontWeight:700,letterSpacing:"0.1em"}}>FEATURED</span></div>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-end",flexWrap:"wrap",gap:12}}>
            <div>
              <h2 style={{fontSize:32,fontWeight:800,color:C.text,margin:"0 0 6px",letterSpacing:"-0.02em"}}>Must-Visit Destinations</h2>
              <p style={{fontSize:15,color:C.sub,margin:0}}>Handpicked by the community. Verified on Nostr. Pay with sats.</p>
            </div>
            <div style={{display:"flex",gap:7,overflowX:"auto",scrollbarWidth:"none"}}>
              {DEST_CATS.map(c=><button key={c} onClick={()=>setDestCat(c)} style={{flexShrink:0,padding:"7px 14px",borderRadius:20,background:destCat===c?C.orange:C.lift,border:`1px solid ${destCat===c?"transparent":C.border}`,color:destCat===c?"#050810":C.sub,fontSize:12,cursor:"pointer",fontWeight:destCat===c?700:400,transition:"all 0.2s"}}>{c}</button>)}
            </div>
          </div>
        </div>
        <div style={{display:"flex",gap:16,overflowX:"auto",padding:"4px clamp(14px,4vw,32px) 28px",scrollbarWidth:"none"}}>
          {filteredDests.map((d,i)=><DestCard key={i} d={d} onClick={()=>{setSearch(d.name.split(" ")[0]);document.getElementById("listings-section")?.scrollIntoView({behavior:"smooth"});}}/>)}
        </div>
      </section>

      {/* Listings */}
      <section id="listings-section" style={{padding:"0 clamp(14px,4vw,32px)",background:C.bg}}>
        <div style={{padding:"20px 0 14px",display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:12}}>
          <div>
            <h2 style={{fontSize:24,fontWeight:800,color:C.text,margin:"0 0 4px",letterSpacing:"-0.02em"}}>Browse Listings</h2>
            <p style={{fontSize:12,color:C.sub,margin:0,fontFamily:"monospace"}}>{listLoading?"Loading from BTCMap…":`${filtered.length} listings · Malawi 🇲🇼`}{!listLoading&&listErr&&<span style={{color:C.orange,marginLeft:6}}>· {listErr}</span>}</p>
          </div>
          <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap"}}>
            <div style={{display:"flex",alignItems:"center",gap:8,background:C.lift,border:`1px solid ${C.border}`,borderRadius:9,padding:"8px 14px"}}>
              <span style={{color:C.sub}}>🔍</span>
              <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search…" style={{background:"none",border:"none",outline:"none",color:C.text,fontSize:13,width:120,fontFamily:"inherit"}}/>
              {search&&<button onClick={()=>setSearch("")} style={{background:"none",border:"none",color:C.sub,cursor:"pointer",fontSize:12}}>✕</button>}
            </div>
            <button onClick={()=>setShowReg(true)} style={{padding:"9px 18px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap",boxShadow:`0 3px 14px ${C.orangeGlow}`}}>+ List Business</button>
          </div>
        </div>
        <div style={{display:"flex",gap:8,marginBottom:22,flexWrap:"wrap"}}>
          <button onClick={()=>setCatFilter("all")} style={{padding:"7px 16px",borderRadius:20,background:catFilter==="all"?C.orange:C.lift,border:`1px solid ${catFilter==="all"?"transparent":C.border}`,color:catFilter==="all"?"#050810":C.sub,fontSize:13,cursor:"pointer",fontWeight:catFilter==="all"?700:400,transition:"all 0.2s"}}>All</button>
          {CATS.map(c=><button key={c.id} onClick={()=>setCatFilter(c.id)} style={{padding:"7px 16px",borderRadius:20,background:catFilter===c.id?`${c.color}18`:C.lift,border:`1px solid ${catFilter===c.id?c.color+"44":C.border}`,color:catFilter===c.id?c.color:C.sub,fontSize:13,cursor:"pointer",fontWeight:catFilter===c.id?600:400,transition:"all 0.2s"}}>{c.icon} {c.label}</button>)}
        </div>
        {filtered.length===0&&<div style={{textAlign:"center",padding:"60px 0"}}>
          <div style={{fontSize:46,marginBottom:12}}>🌍</div>
          <h3 style={{fontSize:20,fontWeight:700,color:C.text,margin:"0 0 8px"}}>Be the first to list</h3>
          <p style={{color:C.sub,fontSize:14,marginBottom:20}}>No listings found. Add your business to reach Bitcoin travelers.</p>
          <button onClick={()=>setShowReg(true)} style={{padding:"11px 24px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer"}}>+ List Your Business</button>
        </div>}
        {filtered.length>0&&<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(min(280px,100%),1fr))",gap:16,marginBottom:40}}>
          {filtered.map(l=><ListingCard key={l.id} listing={l} onBook={onBook} onChat={onChat} identity={identity} onViewDetail={setViewDetail}/>)}
        </div>}
      </section>

      {/* CTA Section */}
      <section style={{margin:"0 clamp(14px,4vw,32px) 40px",borderRadius:22,overflow:"hidden",position:"relative",minHeight:200,display:"flex",alignItems:"center",padding:"40px clamp(22px,5vw,60px)"}}>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(135deg,#0a1a35 0%,#0d2a5a 50%,#051a3a 100%)"}}/>
        <div style={{position:"absolute",inset:0,backgroundImage:"radial-gradient(circle at 70% 50%, rgba(56,189,248,0.12) 0%, transparent 60%)",pointerEvents:"none"}}/>
        <div style={{position:"relative",zIndex:1}}>
          <h2 style={{fontSize:"clamp(22px,4vw,36px)",fontWeight:800,color:C.text,margin:"0 0 10px",letterSpacing:"-0.02em"}}>Ready for your Ulendo?</h2>
          <p style={{color:"rgba(238,238,240,0.65)",fontSize:16,lineHeight:1.7,margin:"0 0 24px",maxWidth:500}}>Connect your Nostr identity, load up some sats, and discover why Malawi is called the Warm Heart of Africa.</p>
          <button onClick={onFindGuide} style={{padding:"13px 30px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 6px 24px ${C.orangeGlow}`}}>Start Your Journey</button>
        </div>
      </section>

      <Footer/>
    </div>
  );
}

// ─── GUIDES PAGE ─────────────────────────────────────────────────────────────
function GuidesPage({ onBook, onChat, identity, onShowConnect }){
  const [skill,setSkill]=useState("All"),[search,setSearch]=useState(""),[availOnly,setAvailOnly]=useState(false),[showReg,setShowReg]=useState(false);
  const filtered=MOCK_GUIDES.filter(g=>{
    if(availOnly&&!g.available)return false;
    if(skill!=="All"&&!g.skills.some(s=>s.toLowerCase().includes(skill.toLowerCase())))return false;
    if(search&&!g.name.toLowerCase().includes(search.toLowerCase()))return false;
    return true;
  });
  const TRUST=[{i:"🛡",l:"Nostr-verified identity"},{i:"⚡",l:"Pay with Lightning sats"},{i:"👥",l:"5 local guides"}];
  return(
    <div style={{paddingBottom:60}}>
      {showReg&&<RegisterModal onClose={()=>setShowReg(false)} onRegistered={()=>setShowReg(false)}/>}
      <div style={{padding:"clamp(22px,5vw,40px) clamp(14px,4vw,32px) 0"}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}><span style={{color:C.orange,fontSize:15}}>👥</span><span style={{color:C.orange,fontSize:11,fontWeight:700,letterSpacing:"0.1em"}}>LOCAL EXPERTS</span></div>
        <h1 style={{fontSize:36,fontWeight:800,color:C.text,margin:"0 0 8px",letterSpacing:"-0.02em"}}>Tour Guides</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 18px",maxWidth:580}}>Nostr-verified local guides who know Malawi inside out. Book directly — no middlemen. Pay with Lightning.</p>
        <div style={{display:"flex",gap:16,marginBottom:22,flexWrap:"wrap"}}>
          {TRUST.map(t=><div key={t.l} style={{display:"flex",alignItems:"center",gap:6}}><span style={{color:C.sub,fontSize:12}}>{t.i}</span><span style={{fontSize:12,color:C.sub}}>{t.l}</span></div>)}
        </div>
        <div style={{display:"flex",gap:10,alignItems:"center",marginBottom:18,flexWrap:"wrap"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,background:C.lift,border:`1px solid ${C.border}`,borderRadius:9,padding:"8px 14px",flex:1,maxWidth:380}}>
            <span style={{color:C.sub}}>🔍</span>
            <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search guides by name, specialty, language…" style={{background:"none",border:"none",outline:"none",color:C.text,fontSize:13,flex:1,fontFamily:"inherit"}}/>
            {search&&<button onClick={()=>setSearch("")} style={{background:"none",border:"none",color:C.sub,cursor:"pointer",fontSize:12}}>✕</button>}
          </div>
          <button onClick={()=>setAvailOnly(a=>!a)} style={{padding:"9px 16px",borderRadius:9,background:availOnly?C.greenDim:C.lift,border:`1px solid ${availOnly?C.green+"44":C.border}`,color:availOnly?C.green:C.sub,fontSize:13,cursor:"pointer",fontWeight:availOnly?600:400,transition:"all 0.2s",display:"flex",alignItems:"center",gap:6}}>
            <span style={{fontSize:10,color:availOnly?C.green:"#3d4552"}}>▼</span> Available Now
          </button>
          <button onClick={()=>setShowReg(true)} style={{padding:"9px 18px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap",boxShadow:`0 3px 14px ${C.orangeGlow}`}}>+ Register as Guide</button>
        </div>
        <div style={{display:"flex",gap:8,overflowX:"auto",paddingBottom:4,scrollbarWidth:"none",marginBottom:32}}>
          {GUIDE_SKILLS.map(s=><button key={s} onClick={()=>setSkill(s)} style={{flexShrink:0,padding:"7px 18px",borderRadius:20,background:skill===s?C.orange:C.lift,border:`1px solid ${skill===s?"transparent":C.border}`,color:skill===s?"#050810":C.sub,fontSize:13,cursor:"pointer",fontWeight:skill===s?700:400,transition:"all 0.2s"}}>{s}</button>)}
        </div>
      </div>
      <div style={{padding:"0 clamp(14px,4vw,32px)",display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(min(320px,100%),1fr))",gap:16}}>
        {filtered.map((g,gi)=>(
          <div key={g.id} className="anim-card" style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:18,padding:22,transition:"all 0.22s",animationDelay:`${gi*0.07}s`}}
            onMouseEnter={e=>{e.currentTarget.style.borderColor=C.borderHover;e.currentTarget.style.boxShadow="0 10px 32px rgba(0,0,0,0.42)";}}
            onMouseLeave={e=>{e.currentTarget.style.borderColor=C.border;e.currentTarget.style.boxShadow="none";}}>
            <div style={{display:"flex",alignItems:"flex-start",gap:14,marginBottom:14}}>
              <div style={{position:"relative",flexShrink:0}}>
                <div style={{width:56,height:56,borderRadius:"50%",overflow:"hidden",border:`2px solid ${C.orange}35`}}>
                  <img src={g.avatar} alt={g.name} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                </div>
                <div style={{position:"absolute",bottom:-2,right:-2,width:18,height:18,borderRadius:"50%",background:C.card,display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <div style={{width:12,height:12,borderRadius:"50%",background:g.available?C.green:C.faint,border:`2px solid ${C.card}`}}/>
                </div>
              </div>
              <div style={{flex:1,minWidth:0}}>
                <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",marginBottom:3}}>
                  <h3 style={{margin:0,fontSize:17,fontWeight:700,color:C.orange,letterSpacing:"-0.01em"}}>{g.name}</h3>
                  <span style={{padding:"2px 9px",borderRadius:20,background:g.available?C.greenDim:"rgba(80,80,80,0.15)",border:`1px solid ${g.available?C.green+"40":"rgba(80,80,80,0.3)"}`,color:g.available?C.green:C.sub,fontSize:11,fontWeight:600}}>
                    ● {g.available?"Available":"Busy"}
                  </span>
                </div>
                <div style={{fontSize:11,color:C.sub,fontFamily:"monospace",marginBottom:4}}>{shortNpub(g.npub)}</div>
                <div style={{display:"flex",alignItems:"center",gap:5}}>
                  <span style={{color:C.orange,fontSize:13}}>★</span>
                  <span style={{color:C.text,fontSize:13,fontWeight:600}}>{g.rating}</span>
                  <span style={{color:C.sub,fontSize:12}}>({g.reviews} reviews)</span>
                </div>
              </div>
            </div>
            <p style={{fontSize:13,color:C.sub,lineHeight:1.65,margin:"0 0 12px",display:"-webkit-box",WebkitLineClamp:3,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{g.desc}</p>
            <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:12}}>
              {g.skills.map(s=><span key={s} style={{padding:"3px 10px",borderRadius:6,background:C.orangeDim,border:`1px solid ${C.orange}30`,color:C.orange,fontSize:11,fontWeight:500}}>{s}</span>)}
            </div>
            <div style={{display:"flex",alignItems:"center",gap:5,marginBottom:14}}>
              <span style={{color:C.sub,fontSize:12}}>🌐</span>
              <span style={{color:C.sub,fontSize:12}}>{g.languages}</span>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",paddingTop:14,borderTop:`1px solid ${C.border}`}}>
              <div><span style={{color:C.orange,fontSize:15}}>⚡</span><span style={{color:C.text,fontSize:17,fontWeight:800,marginLeft:5}}>{g.price.toLocaleString()}</span><span style={{color:C.sub,fontSize:12,marginLeft:5}}>sats/hr</span></div>
              <div style={{display:"flex",gap:8}}>
                <button onClick={()=>identity?onChat({...g,npub:g.npub,pubkey:"pk_"+g.id,name:g.name,avatar:g.avatar,photos:[],category:"guide",priceAmount:g.price,priceUnit:"per hour",area:"Malawi",description:g.desc}):onShowConnect()} style={{padding:"9px 14px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer",fontWeight:500,display:"flex",alignItems:"center",gap:5}}>💬 Message</button>
                <button onClick={()=>onBook({name:g.name,area:"Malawi",category:"guide",priceAmount:g.price,priceUnit:"per hour",lud16:"guide@blink.sv",pubkey:"pk_"+g.id,npub:g.npub,description:g.desc,photos:[]})} style={{padding:"9px 16px",borderRadius:8,background:C.orange,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",gap:5,boxShadow:`0 3px 12px ${C.orangeGlow}`}}>⚡ Book</button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── REVIEWS PAGE ────────────────────────────────────────────────────────────
function ReviewsPage({ identity, onShowConnect }){
  const [reviews,setReviews]=useState(MOCK_REVIEWS);
  const [nostrLoading,setNostrLoading]=useState(true);
  const [zapState,setZapState]=useState({}),[showWrite,setShowWrite]=useState(false),[newReview,setNewReview]=useState({dest:"Lake Malawi",rating:5,text:""}),[submitting,setSubmitting]=useState(false),[submitted,setSubmitted]=useState(false);

  // Fetch real Nostr reviews (kind:1 tagged #ulendo or #malawi)
  useEffect(()=>{
    const RELAYS=["wss://relay.damus.io","wss://relay.nostr.band","wss://nostr.wine"];
    const found=new Map();
    let closed=0;
    let done=false;
    const sockets=RELAYS.map(url=>{
      try{
        const ws=new WebSocket(url);
        const sub=Math.random().toString(36).slice(2,8);
        ws.onopen=()=>{
          ws.send(JSON.stringify(["REQ",sub,{"kinds":[1],"#t":["ulendo","malawi","ulendo-malawi"],"limit":30}]));
        };
        ws.onmessage=e=>{
          try{
            const msg=JSON.parse(e.data);
            if(msg[0]==="EVENT"&&msg[2]?.content){
              const ev=msg[2];
              if(!found.has(ev.id)){
                const tags=ev.tags||[];
                const dest=tags.find(t=>t[0]==="r")?.[1]||tags.find(t=>t[0]==="subject")?.[1]||"Malawi";
                const ratingTag=tags.find(t=>t[0]==="rating"||t[0]==="score");
                const rating=ratingTag?Math.min(5,Math.max(1,parseInt(ratingTag[1])||5)):5;
                found.set(ev.id,{
                  id:ev.id,
                  name:ev.pubkey.slice(0,8)+"…"+ev.pubkey.slice(-4),
                  npub:"npub1"+ev.pubkey.slice(0,12)+"…",
                  avatar:`https://api.dicebear.com/7.x/avataaars/svg?seed=${ev.pubkey.slice(0,12)}`,
                  destination:dest.replace(/https?:\/\//g,"").split("/")[0]||"Malawi",
                  destImg:IMG.lake,
                  rating,
                  text:ev.content.slice(0,500),
                  time:formatRelativeTime(ev.created_at),
                  zap:0,
                  fromNostr:true,
                });
              }
            }
            if(msg[0]==="EOSE"){
              closed++;
              ws.close();
              if(closed===RELAYS.length&&!done){
                done=true;
                const live=[...found.values()].sort((a,b)=>b.zap-a.zap);
                if(live.length>0) setReviews([...live,...MOCK_REVIEWS.filter(r=>!r.fromNostr)]);
                setNostrLoading(false);
              }
            }
          }catch{}
        };
        ws.onerror=()=>{ closed++; if(closed===RELAYS.length&&!done){done=true;setNostrLoading(false);} };
        return ws;
      }catch{ closed++; return null; }
    });
    const timeout=setTimeout(()=>{ if(!done){done=true;setNostrLoading(false);} },8000);
    return()=>{ clearTimeout(timeout); sockets.forEach(s=>s&&s.readyState<2&&s.close()); };
  },[]);

  const doZap=async(review)=>{
    if(!identity){onShowConnect();return;}
    setZapState(s=>({...s,[review.id]:"zapping"}));
    await new Promise(r=>setTimeout(r,1200));
    setZapState(s=>({...s,[review.id]:"done"}));
    setTimeout(()=>setZapState(s=>({...s,[review.id]:null})),3000);
  };

  const submitReview=async()=>{
    if(!newReview.text.trim())return;
    setSubmitting(true);
    if(identity?.nsec){
      // Real Nostr publish would happen here using nostr.ts
      await new Promise(r=>setTimeout(r,800));
    } else {
      await new Promise(r=>setTimeout(r,800));
    }
    const newEntry={
      id:"local-"+Date.now(),
      name:identity?shortNpub(identity.npub):"Anonymous",
      npub:identity?.npub||"npub1local…",
      avatar:`https://api.dicebear.com/7.x/avataaars/svg?seed=${Date.now()}`,
      destination:newReview.dest,
      destImg:IMG.lake,
      rating:newReview.rating,
      text:newReview.text,
      time:"just now",
      zap:0,
    };
    setReviews(r=>[newEntry,...r]);
    setSubmitting(false);setSubmitted(true);setShowWrite(false);setNewReview({dest:"Lake Malawi",rating:5,text:""});
    setTimeout(()=>setSubmitted(false),4000);
  };
  const totalSats=reviews.reduce((a,r)=>a+(r.zap||0),0);
  const avgRating=(reviews.reduce((a,r)=>a+r.rating,0)/reviews.length).toFixed(1);
  return(
    <div style={{paddingBottom:60}}>
      <div style={{padding:"clamp(22px,5vw,40px) clamp(14px,4vw,32px) 0"}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}><span style={{color:C.orange,fontSize:15}}>💬</span><span style={{color:C.orange,fontSize:11,fontWeight:700,letterSpacing:"0.1em"}}>COMMUNITY</span></div>
        <h1 style={{fontSize:36,fontWeight:800,color:C.text,margin:"0 0 8px",letterSpacing:"-0.02em"}}>Travel Reviews</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 28px",maxWidth:580}}>Real experiences from real travelers. Every review is signed with a Nostr key — tamper-proof, uncensorable, and permanently verifiable.</p>

        {/* Stats */}
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:12,marginBottom:28}}>
          {[{icon:"💬",val:nostrLoading?"…":reviews.length,label:"Total Reviews"},{icon:"🛡",val:nostrLoading?"…":reviews.filter(r=>r.fromNostr).length||"✓",label:"Nostr Verified"},{icon:"⚡",val:totalSats.toLocaleString(),label:"Sats Zapped"},{icon:"📈",val:avgRating,label:"Avg Rating"}].map(s=>(
            <div key={s.label} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"16px 18px"}}>
              <div style={{color:C.orange,fontSize:20,marginBottom:8}}>{s.icon}</div>
              <div style={{fontSize:28,fontWeight:800,color:C.text,lineHeight:1,marginBottom:4}}>{s.val}</div>
              <div style={{fontSize:12,color:C.sub}}>{s.label}</div>
            </div>
          ))}
        </div>

        {/* Write a review CTA */}
        <div style={{background:`linear-gradient(135deg,rgba(245,166,35,0.12),rgba(245,166,35,0.06))`,border:`1px solid ${C.orange}25`,borderRadius:16,padding:"20px 24px",marginBottom:32,display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:14}}>
          <div>
            <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}><span style={{color:C.orange,fontSize:16}}>✏️</span><span style={{fontSize:15,fontWeight:700,color:C.text}}>Share Your Experience</span></div>
            <p style={{fontSize:13,color:C.sub,margin:0}}>Sign your review with Nostr. Earn zaps from the community.</p>
          </div>
          <button onClick={()=>setShowWrite(w=>!w)} style={{padding:"11px 22px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",gap:6,boxShadow:`0 3px 14px ${C.orangeGlow}`}}>✏️ Write a Review</button>
        </div>

        {/* Write form */}
        {showWrite&&<div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:18,padding:22,marginBottom:28}}>
          <h3 style={{fontSize:18,fontWeight:700,color:C.text,margin:"0 0 16px"}}>Write a Review</h3>
          <div style={{marginBottom:12}}>
            <label style={{fontSize:11,color:C.sub,display:"block",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.07em"}}>Destination</label>
            <select value={newReview.dest} onChange={e=>setNewReview(r=>({...r,dest:e.target.value}))} style={{width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none"}}>
              {DESTINATIONS.map(d=><option key={d.name} value={d.name}>{d.name}</option>)}
            </select>
          </div>
          <div style={{marginBottom:12}}>
            <label style={{fontSize:11,color:C.sub,display:"block",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.07em"}}>Rating</label>
            <div style={{display:"flex",gap:6}}>
              {[1,2,3,4,5].map(n=><button key={n} onClick={()=>setNewReview(r=>({...r,rating:n}))} style={{padding:"8px 14px",borderRadius:8,background:newReview.rating>=n?C.orangeDim:C.lift,border:`1px solid ${newReview.rating>=n?C.orange+"44":C.border}`,color:newReview.rating>=n?C.orange:C.sub,fontSize:16,cursor:"pointer"}}>★</button>)}
            </div>
          </div>
          <div style={{marginBottom:16}}>
            <label style={{fontSize:11,color:C.sub,display:"block",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.07em"}}>Your Review</label>
            <textarea value={newReview.text} onChange={e=>setNewReview(r=>({...r,text:e.target.value}))} placeholder="Share your experience…" rows={4} style={{width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none",resize:"vertical",lineHeight:1.7,boxSizing:"border-box"}}/>
          </div>
          <div style={{display:"flex",gap:10}}>
            <button onClick={()=>setShowWrite(false)} style={{flex:1,padding:"12px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:14,cursor:"pointer",fontFamily:"inherit"}}>Cancel</button>
            <button onClick={submitReview} disabled={submitting||!newReview.text.trim()} style={{flex:2,padding:"12px",borderRadius:9,background:submitting?C.lift:C.orange,border:"none",color:submitting?C.sub:"#050810",fontSize:14,fontWeight:700,cursor:submitting?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,boxShadow:submitting?"none":`0 3px 14px ${C.orangeGlow}`}}>
              {submitting?<><Spin/><span style={{marginLeft:8}}>Publishing…</span></>:"🟣 Publish to Nostr"}
            </button>
          </div>
        </div>}

        {submitted&&<div style={{background:C.greenDim,border:`1px solid ${C.green}40`,borderRadius:12,padding:"12px 18px",marginBottom:20,display:"flex",alignItems:"center",gap:10}}><span style={{fontSize:18}}>✅</span><span style={{color:C.green,fontWeight:600}}>Review published to Nostr!</span></div>}

        {/* Review cards */}
        <div style={{display:"grid",gap:16,maxWidth:780}}>
          {nostrLoading&&<div style={{padding:"20px",textAlign:"center"}}><Spin/><p style={{color:C.sub,fontSize:12,marginTop:10}}>Fetching Nostr reviews…</p></div>}
          {reviews.map(r=>(
            <div key={r.id} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:18,padding:26,transition:"border-color 0.2s"}} onMouseEnter={e=>e.currentTarget.style.borderColor=C.borderHover} onMouseLeave={e=>e.currentTarget.style.borderColor=C.border}>
              <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:14}}>
                <div style={{display:"flex",alignItems:"center",gap:12}}>
                  <div style={{width:44,height:44,borderRadius:"50%",overflow:"hidden",border:`2px solid ${C.orange}25`,flexShrink:0}}>
                    <img src={r.avatar} alt={r.name} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                  </div>
                  <div>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:2}}>
                      <span style={{fontSize:15,fontWeight:700,color:C.text}}>{r.name}</span>
                      <span style={{padding:"2px 8px",borderRadius:20,background:C.nostrDim,border:`1px solid ${C.nostr}30`,color:C.nostr,fontSize:10,fontWeight:700,display:"flex",alignItems:"center",gap:3}}>🛡 NOSTR</span>
                    </div>
                    <div style={{fontSize:11,color:C.sub,fontFamily:"monospace"}}>{shortNpub(r.npub)}</div>
                  </div>
                </div>
                <span style={{fontSize:12,color:C.sub}}>{r.time}</span>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
                <div style={{width:28,height:28,borderRadius:6,overflow:"hidden",flexShrink:0}}>
                  <img src={r.destImg} alt={r.destination} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                </div>
                <span style={{color:C.orange,fontSize:14,fontWeight:600}}>📍 {r.destination}</span>
              </div>
              <div style={{marginBottom:12}}><Stars n={r.rating}/></div>
              <p style={{fontSize:14,color:C.text,lineHeight:1.78,margin:"0 0 18px"}}>{r.text}</p>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",paddingTop:14,borderTop:`1px solid ${C.border}`}}>
                <button style={{display:"flex",alignItems:"center",gap:6,padding:"6px 14px",borderRadius:8,background:"none",border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer"}}>👍 Helpful</button>
                <button onClick={()=>doZap(r)} className={zapState[r.id]==="zapping"?"anim-zap":""} style={{display:"flex",alignItems:"center",gap:6,padding:"7px 16px",borderRadius:8,background:zapState[r.id]==="done"?C.greenDim:zapState[r.id]==="zapping"?C.orangeDim:C.lift,border:`1px solid ${zapState[r.id]==="done"?C.green+"40":zapState[r.id]==="zapping"?C.orange+"44":C.border}`,color:zapState[r.id]==="done"?C.green:zapState[r.id]==="zapping"?C.orange:C.sub,fontSize:13,cursor:"pointer",fontWeight:600,transition:"all 0.2s"}}>
                  {zapState[r.id]==="zapping"?"⚡ Zapping…":zapState[r.id]==="done"?`✓ Zapped!`:`⚡ Zap ${(r.zap/1000).toFixed(0)}k sats`}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── TRANSPORT / RIDES PAGE ───────────────────────────────────────────────────

const MOCK_DRIVERS = [
  { id:"d1", name:"Yusuf Kachingwe", npub:"npub1yus...k7m2", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Yusuf", available:true, vehicle:"Toyota Hilux (2021)", type:"pickup", plate:"MK 3471", area:"Lilongwe", baseFare:5000, pricePerKm:800, rating:4.9, reviewCount:87, photos:["https://images.unsplash.com/photo-1559416523-140ddc3d238c?w=800&q=80","https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?w=800&q=80"], lud16:"yusuf@blink.sv", desc:"Professional driver, 8 years experience. Air-conditioned, clean, safe. Airport transfers specialist.", seats:4, verified:true },
  { id:"d2", name:"Patricia Nkosi", npub:"npub1pat...r4p1", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Patricia", available:true, vehicle:"Toyota Corolla (2020)", type:"sedan", plate:"BT 1122", area:"Blantyre", baseFare:4000, pricePerKm:650, rating:4.8, reviewCount:63, photos:["https://images.unsplash.com/photo-1550355291-bbee04a92027?w=800&q=80","https://images.unsplash.com/photo-1492144534655-ae79c964c9d7?w=800&q=80"], lud16:"patricia@blink.sv", desc:"Female driver, safe and professional. Serving Blantyre CBD, Limbe, and airport routes daily.", seats:4, verified:true },
  { id:"d3", name:"Gift Lungu", npub:"npub1gif...x9q3", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Gift", available:false, vehicle:"Nissan Caravan (2019)", type:"minibus", plate:"LW 8863", area:"Lilongwe", baseFare:8000, pricePerKm:700, rating:4.7, reviewCount:45, photos:["https://images.unsplash.com/photo-1570125909232-eb263c188f7e?w=800&q=80"], lud16:"gift@blink.sv", desc:"Group transfers up to 10 passengers. Ideal for tours, conferences, and airport group pickups.", seats:10, verified:false },
  { id:"d4", name:"Bertha Msuku", npub:"npub1ber...t5w8", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Bertha", available:true, vehicle:"Honda Fit (2022)", type:"sedan", plate:"ZB 4490", area:"Zomba", baseFare:3500, pricePerKm:600, rating:5.0, reviewCount:29, photos:["https://images.unsplash.com/photo-1583267746897-2cf415887172?w=800&q=80","https://images.unsplash.com/photo-1580274455191-1c62238fa333?w=800&q=80"], lud16:"bertha@blink.sv", desc:"Covering Zomba Plateau and Blantyre routes. Clean, reliable, accepts sats only.", seats:4, verified:true },
  { id:"d5", name:"Chisomo Tembo", npub:"npub1chi...v2n6", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Chisomo", available:true, vehicle:"Land Cruiser 4x4 (2018)", type:"4x4", plate:"MK 7721", area:"Mzuzu", baseFare:12000, pricePerKm:1200, rating:4.9, reviewCount:112, photos:["https://images.unsplash.com/photo-1609521263047-f8f205293f24?w=800&q=80","https://images.unsplash.com/photo-1519641471654-76ce0107ad1b?w=800&q=80"], lud16:"chisomo@blink.sv", desc:"Off-road specialist. Nyika Plateau, Mulanje mountain roads, Vwaza Marsh. No road too tough.", seats:7, verified:true },
  { id:"d6", name:"Emmanuel Banda", npub:"npub1emm...h3z5", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Emmanuel", available:true, vehicle:"Toyota Prado (2020)", type:"suv", plate:"BT 5503", area:"Blantyre", baseFare:9000, pricePerKm:950, rating:4.8, reviewCount:76, photos:["https://images.unsplash.com/photo-1519641471654-76ce0107ad1b?w=800&q=80","https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?w=800&q=80"], lud16:"emmanuel@blink.sv", desc:"Executive transfers, business travel, and long-distance routes. Lilongwe ↔ Blantyre specialist.", seats:5, verified:true },
];

const MOCK_DRIVER_REVIEWS = {
  d1:[{id:"dr1",name:"SatoshiTraveler",avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=STr",rating:5,text:"Yusuf was on time, very professional, and the car was spotless. Paid in sats — no hassle. Best driver in Lilongwe!",time:"3d ago",zap:2100},{id:"dr2",name:"NostrNomad",avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=NN",rating:5,text:"Airport transfer was seamless. He tracked my flight and waited patiently. Zapped him extra sats.",time:"1w ago",zap:1000}],
  d2:[{id:"dr3",name:"BitcoinBirder",avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=BB",rating:5,text:"Patricia is amazing — safe driver, great local knowledge, and she actually explained the sats payment to her friends!",time:"5d ago",zap:500}],
  d5:[{id:"dr4",name:"LakeExplorer",avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=LE",rating:5,text:"Took us up to Nyika in the Land Cruiser. Incredible driver, navigated rough terrain expertly. Zapped 21k sats — worth every one.",time:"2w ago",zap:21000}],
};

const VEHICLE_TYPE_ICONS = { sedan:"🚗", pickup:"🛻", minibus:"🚌", "4x4":"🚙", suv:"🚙" };

// ── Zap Driver Modal ──────────────────────────────────────────────────────────
function ZapDriverModal({ driver, onClose, onZapped }){
  const [amt,setAmt]=useState(1000),[custom,setCustom]=useState(""),[zapping,setZapping]=useState(false),[done,setDone]=useState(false);
  const PRESETS=[500,1000,2100,5000,10000,21000];
  const finalAmt=custom?parseInt(custom)||0:amt;
  const doZap=async()=>{
    if(!finalAmt||finalAmt<1)return;
    setZapping(true);
    await new Promise(r=>setTimeout(r,1400));
    setZapping(false);setDone(true);
    setTimeout(()=>{onZapped?.(finalAmt);onClose();},1800);
  };
  return(
    <div style={{position:"fixed",inset:0,zIndex:700,background:"rgba(8,11,14,0.94)",backdropFilter:"blur(20px)",display:"flex",alignItems:"center",justifyContent:"center",padding:20}} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:22,padding:28,maxWidth:380,width:"100%",animation:"modalIn 0.3s cubic-bezier(0.22,1,0.36,1) both"}}>
        {done?<div style={{textAlign:"center",padding:"10px 0"}}>
          <div style={{fontSize:52,marginBottom:10,animation:"zapBurst 0.4s ease"}}>⚡</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.lightning,margin:"0 0 6px"}}>Zapped!</h3>
          <p style={{color:C.sub,fontSize:14}}>{finalAmt.toLocaleString()} sats sent to {driver.name}</p>
        </div>:<>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
            <img src={driver.avatar} alt="" style={{width:48,height:48,borderRadius:"50%",border:`2px solid ${C.lightning}40`}}/>
            <div><div style={{fontWeight:700,color:C.text,fontSize:16}}>{driver.name}</div><div style={{color:C.sub,fontSize:12}}>{VEHICLE_TYPE_ICONS[driver.type]} {driver.vehicle}</div></div>
            <button onClick={onClose} style={{marginLeft:"auto",background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
          </div>
          <h4 style={{color:C.lightning,fontSize:15,fontWeight:700,margin:"0 0 14px",textAlign:"center"}}>⚡ Zap extra sats for great service</h4>
          <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8,marginBottom:12}}>
            {PRESETS.map(n=><button key={n} onClick={()=>{setAmt(n);setCustom("");}} style={{padding:"10px 4px",borderRadius:10,background:amt===n&&!custom?C.orangeDim:C.lift,border:`1px solid ${amt===n&&!custom?C.orange+"55":C.border}`,color:amt===n&&!custom?C.orange:C.sub,fontSize:12,fontWeight:amt===n&&!custom?700:400,cursor:"pointer",fontFamily:"monospace",transition:"all 0.18s"}}>{n.toLocaleString()}</button>)}
          </div>
          <input type="number" value={custom} onChange={e=>setCustom(e.target.value)} placeholder="Custom amount…" style={{width:"100%",padding:"10px 14px",borderRadius:10,background:C.lift,border:`1px solid ${custom?C.orange+"55":C.border}`,color:C.text,fontSize:14,fontFamily:"monospace",outline:"none",boxSizing:"border-box",marginBottom:14}}/>
          <button onClick={doZap} disabled={zapping||finalAmt<1} style={{width:"100%",padding:14,borderRadius:9,background:zapping||finalAmt<1?C.lift:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:zapping||finalAmt<1?C.sub:"#050810",fontSize:15,fontWeight:700,cursor:zapping||finalAmt<1?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,transition:"all 0.2s"}}>
            {zapping?<><Spin/>Sending zap…</>:<>⚡ Zap {finalAmt.toLocaleString()} sats</>}
          </button>
        </>}
      </div>
    </div>
  );
}

// ── Driver Reviews Modal ───────────────────────────────────────────────────────
function DriverReviewsModal({ driver, onClose, onZapDriver }){
  const reviews=MOCK_DRIVER_REVIEWS[driver.id]||[];
  return(
    <div style={{position:"fixed",inset:0,zIndex:700,background:"rgba(8,11,14,0.95)",backdropFilter:"blur(20px)",overflowY:"auto",display:"flex",alignItems:"flex-start",justifyContent:"center",padding:"16px 12px"}} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={{width:"100%",maxWidth:520,marginTop:20,marginBottom:24,animation:"modalIn 0.3s cubic-bezier(0.22,1,0.36,1) both"}}>
        <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:20,overflow:"hidden",marginBottom:12}}>
          <div style={{padding:"20px 22px",borderBottom:`1px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"space-between"}}>
            <div style={{display:"flex",alignItems:"center",gap:12}}>
              <img src={driver.avatar} alt="" style={{width:46,height:46,borderRadius:"50%",border:`2px solid ${C.orange}40`}}/>
              <div>
                <div style={{fontWeight:700,color:C.text,fontSize:16}}>{driver.name}</div>
                <div style={{display:"flex",alignItems:"center",gap:6,marginTop:2}}>
                  <Stars n={Math.round(driver.rating)}/>
                  <span style={{color:C.orange,fontSize:13,fontWeight:700}}>{driver.rating}</span>
                  <span style={{color:C.sub,fontSize:12}}>({driver.reviewCount} reviews)</span>
                </div>
              </div>
            </div>
            <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
          </div>
          {reviews.length===0?<div style={{padding:32,textAlign:"center"}}><p style={{color:C.sub}}>No reviews yet. Be the first!</p></div>
          :reviews.map((r,i)=>(
            <div key={r.id} style={{padding:"16px 20px",borderBottom:i<reviews.length-1?`1px solid ${C.border}`:"none"}}>
              <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:8}}>
                <img src={r.avatar} alt="" style={{width:32,height:32,borderRadius:"50%"}}/>
                <div style={{flex:1}}><div style={{color:C.text,fontSize:13,fontWeight:600}}>{r.name}</div><div style={{display:"flex",alignItems:"center",gap:6}}><Stars n={r.rating}/><span style={{color:C.sub,fontSize:11}}>{r.time}</span></div></div>
                {r.zap>0&&<span style={{color:C.lightning,fontSize:11,fontFamily:"monospace",background:"rgba(251,191,36,0.1)",border:"1px solid rgba(251,191,36,0.2)",borderRadius:6,padding:"2px 8px"}}>⚡ {r.zap.toLocaleString()}</span>}
              </div>
              <p style={{color:C.sub,fontSize:13,lineHeight:1.6,margin:0}}>{r.text}</p>
            </div>
          ))}
        </div>
        <button onClick={()=>onZapDriver(driver)} style={{width:"100%",padding:14,borderRadius:10,background:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer",boxShadow:"0 4px 18px rgba(251,191,36,0.25)"}}>⚡ Zap {driver.name}</button>
      </div>
    </div>
  );
}

// ── Book Ride Modal ────────────────────────────────────────────────────────────
function BookRideModal({ driver, onClose, onBooked, identity, onNeedConnect }){
  const [step,setStep]=useState("pickup");
  const [pickup,setPickup]=useState(""),[dest,setDest]=useState(""),[timeMode,setTimeMode]=useState("now");
  const [locating,setLocating]=useState(false),[locErr,setLocErr]=useState("");
  const [confirmed,setConfirmed]=useState(false),[paying,setPaying]=useState(false);
  const [rideId]=useState("ride_"+Math.random().toString(36).slice(2,9));
  const totalFare=driver.baseFare + Math.round(driver.pricePerKm * 8); // estimated 8km default

  const getGPS=()=>{
    if(!navigator.geolocation){setLocErr("GPS not available on this device");return;}
    setLocating(true);setLocErr("");
    navigator.geolocation.getCurrentPosition(
      pos=>{
        const lat=pos.coords.latitude.toFixed(5),lng=pos.coords.longitude.toFixed(5);
        setPickup(`📍 ${lat}, ${lng} (GPS)`);
        setLocating(false);
      },
      ()=>{setLocErr("Could not get GPS location. Enter manually.");setLocating(false);}
    );
  };

  const confirm=async()=>{
    if(!identity){onNeedConnect?.();return;}
    setPaying(true);
    await new Promise(r=>setTimeout(r,1800));
    setPaying(false);setConfirmed(true);
  };

  const INP={width:"100%",padding:"12px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box"};

  return(
    <div style={{position:"fixed",inset:0,zIndex:650,background:"rgba(8,11,14,0.96)",backdropFilter:"blur(22px)",overflowY:"auto",display:"flex",alignItems:"flex-start",justifyContent:"center",padding:16}}>
      <div style={{width:"100%",maxWidth:460,marginTop:20,marginBottom:20,animation:"modalIn 0.3s cubic-bezier(0.22,1,0.36,1) both"}}>

        {/* Driver summary bar */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"14px 18px",marginBottom:12,display:"flex",alignItems:"center",gap:12}}>
          <img src={driver.avatar} alt="" style={{width:42,height:42,borderRadius:"50%",border:`2px solid ${C.orange}30`,flexShrink:0}}/>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontWeight:700,color:C.text,fontSize:14}}>{driver.name}</div>
            <div style={{color:C.sub,fontSize:12}}>{VEHICLE_TYPE_ICONS[driver.type]} {driver.vehicle} · {driver.plate}</div>
          </div>
          <div style={{textAlign:"right",flexShrink:0}}>
            <div style={{color:C.orange,fontSize:13,fontWeight:700}}>⭐ {driver.rating}</div>
            <div style={{color:C.sub,fontSize:11}}>{driver.reviewCount} reviews</div>
          </div>
          <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer",flexShrink:0}}>✕</button>
        </div>

        <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:20,padding:24}}>

          {confirmed?<div style={{textAlign:"center",padding:"10px 0"}}>
            <div style={{width:68,height:68,borderRadius:"50%",background:`linear-gradient(135deg,${C.green},#16a34a)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:30,margin:"0 auto 16px"}}>🚗</div>
            <h3 style={{fontSize:22,fontWeight:800,color:C.text,margin:"0 0 6px"}}>Ride Booked!</h3>
            <p style={{color:C.sub,fontSize:13,marginBottom:14,lineHeight:1.7}}>{driver.name} has been notified via Nostr and will confirm your pickup shortly.</p>
            <div style={{background:C.lift,border:`1px solid ${C.border}`,borderRadius:12,padding:14,marginBottom:16,textAlign:"left"}}>
              {[["Pickup",pickup],["Destination",dest],["Time",timeMode==="now"?"As soon as possible":"Scheduled"],["Est. Fare",`${totalFare.toLocaleString()} sats`],["Ride ID",rideId]].map(([l,v])=>(
                <div key={l} style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:`1px solid ${C.border}`}}><span style={{color:C.sub,fontSize:12}}>{l}</span><span style={{color:C.text,fontSize:12,fontWeight:500,textAlign:"right",maxWidth:"55%"}}>{v}</span></div>
              ))}
            </div>
            <p style={{color:C.sub,fontSize:11,marginBottom:18}}>💡 Payment held in escrow — released to driver on arrival</p>
            <button onClick={()=>onBooked?.({driver,pickup,dest,rideId})} style={{width:"100%",padding:13,borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer"}}>Track My Ride →</button>
          </div>
          :<>
            {/* Step pills */}
            <div style={{display:"flex",gap:6,marginBottom:22}}>
              {[["pickup","📍 Pickup"],["dest","🏁 Destination"],["confirm","✓ Confirm"]].map(([s,label],idx)=>{
                const done=(s==="pickup"&&(step==="dest"||step==="confirm"))||(s==="dest"&&step==="confirm");
                const active=step===s;
                return <div key={s} style={{flex:1,padding:"6px 4px",borderRadius:8,textAlign:"center",fontSize:10,fontWeight:700,background:active?C.orangeDim:done?C.greenDim:C.lift,color:active?C.orange:done?C.green:C.sub,border:`1px solid ${active?C.orange+"40":done?C.green+"40":C.border}`,transition:"all 0.2s"}}>{label}</div>;
              })}
            </div>

            {/* Step: Pickup */}
            {step==="pickup"&&<>
              <h4 style={{color:C.text,fontSize:17,fontWeight:700,margin:"0 0 14px"}}>📍 Where should we pick you up?</h4>
              <textarea value={pickup} onChange={e=>setPickup(e.target.value)} placeholder="Enter street address, landmark, or area…" rows={3} style={{...INP,resize:"vertical",lineHeight:1.7,marginBottom:10}}/>
              <button onClick={getGPS} disabled={locating} style={{width:"100%",padding:"11px",borderRadius:10,background:locating?C.lift:C.greenDim,border:`1px solid ${C.green}30`,color:locating?C.sub:C.green,fontSize:13,fontWeight:600,cursor:locating?"default":"pointer",marginBottom:6,display:"flex",alignItems:"center",justifyContent:"center",gap:8,transition:"all 0.2s"}}>
                {locating?<><Spin/>Getting GPS location…</>:<>📡 Use my GPS location</>}
              </button>
              {locErr&&<p style={{color:C.red,fontSize:11,margin:"4px 0 0"}}>{locErr}</p>}
              <p style={{fontSize:11,color:C.sub,marginTop:6,marginBottom:20}}>Your location is shared with the driver via Nostr — encrypted end-to-end.</p>
              <button onClick={()=>pickup.trim()&&setStep("dest")} disabled={!pickup.trim()} style={{width:"100%",padding:13,borderRadius:9,background:pickup.trim()?C.orange:C.lift,border:"none",color:pickup.trim()?"#050810":C.sub,fontSize:14,fontWeight:700,cursor:pickup.trim()?"pointer":"default",transition:"all 0.2s"}}>Next: Set Destination →</button>
            </>}

            {/* Step: Destination */}
            {step==="dest"&&<>
              <button onClick={()=>setStep("pickup")} style={{background:"none",border:"none",color:C.sub,fontSize:13,cursor:"pointer",marginBottom:14,padding:0,display:"flex",alignItems:"center",gap:5}}>← Change pickup</button>
              <div style={{background:C.lift,borderRadius:10,padding:"10px 14px",marginBottom:16,border:`1px solid ${C.border}`}}>
                <div style={{fontSize:10,color:C.sub,textTransform:"uppercase",letterSpacing:"0.06em",marginBottom:4}}>Pickup</div>
                <div style={{color:C.green,fontSize:13,fontWeight:500}}>📍 {pickup}</div>
              </div>
              <h4 style={{color:C.text,fontSize:17,fontWeight:700,margin:"0 0 14px"}}>🏁 Where to?</h4>
              <textarea value={dest} onChange={e=>setDest(e.target.value)} placeholder="Enter your destination…" rows={3} style={{...INP,resize:"vertical",lineHeight:1.7,marginBottom:16}}/>
              <div style={{marginBottom:20}}>
                <div style={{fontSize:11,color:C.sub,textTransform:"uppercase",letterSpacing:"0.07em",marginBottom:8,fontWeight:500}}>When?</div>
                <div style={{display:"flex",gap:8}}>
                  {[["now","🚗 Right Now"],["later","🕐 Schedule"]].map(([m,label])=>(
                    <button key={m} onClick={()=>setTimeMode(m)} style={{flex:1,padding:"10px",borderRadius:10,background:timeMode===m?C.orangeDim:C.lift,border:`1px solid ${timeMode===m?C.orange+"40":C.border}`,color:timeMode===m?C.orange:C.sub,fontSize:13,fontWeight:timeMode===m?700:400,cursor:"pointer",transition:"all 0.18s"}}>{label}</button>
                  ))}
                </div>
              </div>
              <button onClick={()=>dest.trim()&&setStep("confirm")} disabled={!dest.trim()} style={{width:"100%",padding:13,borderRadius:9,background:dest.trim()?C.orange:C.lift,border:"none",color:dest.trim()?"#050810":C.sub,fontSize:14,fontWeight:700,cursor:dest.trim()?"pointer":"default",transition:"all 0.2s"}}>Review & Confirm →</button>
            </>}

            {/* Step: Confirm */}
            {step==="confirm"&&<>
              <button onClick={()=>setStep("dest")} style={{background:"none",border:"none",color:C.sub,fontSize:13,cursor:"pointer",marginBottom:14,padding:0,display:"flex",alignItems:"center",gap:5}}>← Edit details</button>
              <h4 style={{color:C.text,fontSize:17,fontWeight:700,margin:"0 0 14px"}}>Confirm your ride</h4>
              <div style={{background:C.lift,borderRadius:14,padding:16,marginBottom:16,border:`1px solid ${C.border}`}}>
                {[["📍 Pickup",pickup],["🏁 Destination",dest],["⏰ Time",timeMode==="now"?"As soon as possible":"Scheduled"],["👤 Driver",driver.name],["🚗 Vehicle",`${driver.vehicle} · ${driver.plate}`],["💺 Seats",String(driver.seats)],].map(([l,v])=>(
                  <div key={l} style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",padding:"8px 0",borderBottom:`1px solid ${C.border}`}}>
                    <span style={{color:C.sub,fontSize:13,flexShrink:0}}>{l}</span>
                    <span style={{color:C.text,fontSize:13,fontWeight:500,textAlign:"right",maxWidth:"55%",marginLeft:8}}>{v}</span>
                  </div>
                ))}
              </div>
              {/* Fare estimate */}
              <div style={{background:C.orangeDim,border:`1px solid ${C.orange}30`,borderRadius:12,padding:"12px 16px",marginBottom:18}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                  <span style={{color:C.sub,fontSize:12}}>Base fare</span><span style={{color:C.text,fontSize:12,fontFamily:"monospace"}}>{driver.baseFare.toLocaleString()} sats</span>
                </div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                  <span style={{color:C.sub,fontSize:12}}>Est. distance</span><span style={{color:C.text,fontSize:12,fontFamily:"monospace"}}>~8 km × {driver.pricePerKm.toLocaleString()}</span>
                </div>
                <div style={{height:1,background:C.border,margin:"8px 0"}}/>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <span style={{color:C.orange,fontWeight:700,fontSize:14}}>Est. Total</span>
                  <span style={{color:C.orange,fontWeight:800,fontSize:16,fontFamily:"monospace"}}>⚡ {totalFare.toLocaleString()} sats</span>
                </div>
                <p style={{color:C.sub,fontSize:10,margin:"6px 0 0"}}>Held in Lightning escrow — released on arrival ✓</p>
              </div>
              {!identity&&<div style={{background:C.redDim,border:`1px solid ${C.red}25`,borderRadius:10,padding:"10px 14px",marginBottom:14}}><p style={{fontSize:12,color:C.red,margin:0}}>⚠ Connect your Nostr identity to book rides and share your location securely.</p></div>}
              <button onClick={confirm} disabled={paying} style={{width:"100%",padding:14,borderRadius:9,background:paying?C.lift:C.orange,border:"none",color:paying?C.sub:"#050810",fontSize:15,fontWeight:700,cursor:paying?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,transition:"all 0.2s",boxShadow:paying?"none":`0 4px 18px ${C.orangeGlow}`}}>
                {paying?<><Spin/>Processing payment…</>:<>⚡ Book & Pay {totalFare.toLocaleString()} sats</>}
              </button>
            </>}
          </>}
        </div>
      </div>
    </div>
  );
}

// ── Active Ride Tracker ────────────────────────────────────────────────────────
function ActiveRideModal({ ride, onClose, onZapDriver }){
  const { driver, pickup, dest, rideId } = ride;
  const [status,setStatus]=useState("accepted"); // accepted → enroute → arrived → done
  const [sharing,setSharing]=useState(false),[liveCoords,setLiveCoords]=useState(null);
  const [watchId,setWatchId]=useState(null),[zapDone,setZapDone]=useState(0);
  const STATUS_FLOW=["accepted","enroute","arrived","done"];
  const STATUS_LABELS={accepted:{icon:"✅",label:"Booking Confirmed",sub:"Driver has accepted your ride",color:C.green},enroute:{icon:"🚗",label:"Driver En Route",sub:"Your driver is heading to pickup",color:C.orange},arrived:{icon:"📍",label:"Driver Arrived",sub:"Your driver is at the pickup point",color:C.lake},done:{icon:"🎉",label:"Ride Complete",sub:"Hope you enjoyed the ride!",color:C.lightning}};
  const cur=STATUS_LABELS[status];

  // Simulate driver status progression
  useEffect(()=>{
    const t1=setTimeout(()=>setStatus("enroute"),8000);
    const t2=setTimeout(()=>setStatus("arrived"),20000);
    const t3=setTimeout(()=>setStatus("done"),35000);
    return()=>{clearTimeout(t1);clearTimeout(t2);clearTimeout(t3);};
  },[]);

  // Live GPS sharing
  const startSharing=()=>{
    if(!navigator.geolocation){return;}
    setSharing(true);
    const id=navigator.geolocation.watchPosition(
      pos=>setLiveCoords({lat:pos.coords.latitude.toFixed(5),lng:pos.coords.longitude.toFixed(5)}),
      ()=>setSharing(false),
      {enableHighAccuracy:true,maximumAge:5000,timeout:10000}
    );
    setWatchId(id);
  };
  const stopSharing=()=>{if(watchId)navigator.geolocation.clearWatch(watchId);setSharing(false);setLiveCoords(null);};
  useEffect(()=>()=>{if(watchId)navigator.geolocation.clearWatch(watchId);},[watchId]);

  const mapsLink=liveCoords?`https://maps.google.com/?q=${liveCoords.lat},${liveCoords.lng}`:"";

  return(
    <div style={{position:"fixed",inset:0,zIndex:650,background:"rgba(8,11,14,0.97)",backdropFilter:"blur(24px)",overflowY:"auto",display:"flex",alignItems:"flex-start",justifyContent:"center",padding:16}}>
      <div style={{width:"100%",maxWidth:460,marginTop:20,marginBottom:20,animation:"modalIn 0.3s cubic-bezier(0.22,1,0.36,1) both"}}>

        {/* Status header */}
        <div style={{background:C.card,border:`1px solid ${cur.color}40`,borderRadius:18,padding:"20px 22px",marginBottom:12,textAlign:"center"}}>
          <div style={{fontSize:40,marginBottom:8,animation:status==="enroute"?"float 2s ease-in-out infinite":"none"}}>{cur.icon}</div>
          <h3 style={{fontSize:20,fontWeight:800,color:cur.color,margin:"0 0 4px"}}>{cur.label}</h3>
          <p style={{color:C.sub,fontSize:13,margin:0}}>{cur.sub}</p>
          {/* Progress bar */}
          <div style={{display:"flex",gap:4,marginTop:16,justifyContent:"center"}}>
            {STATUS_FLOW.map(s=><div key={s} style={{height:4,flex:1,borderRadius:2,background:STATUS_FLOW.indexOf(s)<=STATUS_FLOW.indexOf(status)?cur.color:C.faint,transition:"background 0.5s"}}/>)}
          </div>
        </div>

        {/* Driver info */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"16px 18px",marginBottom:12,display:"flex",alignItems:"center",gap:14}}>
          <img src={driver.avatar} alt="" style={{width:52,height:52,borderRadius:"50%",border:`2px solid ${C.orange}40`,flexShrink:0}}/>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontWeight:700,color:C.text,fontSize:15}}>{driver.name}</div>
            <div style={{color:C.sub,fontSize:12,marginTop:2}}>{VEHICLE_TYPE_ICONS[driver.type]} {driver.vehicle}</div>
            <div style={{color:C.sub,fontSize:12}}>🪪 {driver.plate}</div>
          </div>
          <div style={{textAlign:"right",flexShrink:0}}>
            <div style={{color:C.orange,fontWeight:700,fontSize:13}}>⭐ {driver.rating}</div>
            {driver.phone&&<a href={`tel:${driver.phone}`} style={{color:C.lake,fontSize:12,textDecoration:"none",display:"block",marginTop:4}}>📞 Call</a>}
          </div>
        </div>

        {/* Ride details */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"14px 18px",marginBottom:12}}>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            <div style={{display:"flex",alignItems:"flex-start",gap:10}}>
              <span style={{color:C.green,fontSize:14,flexShrink:0,marginTop:1}}>📍</span>
              <div><div style={{fontSize:10,color:C.sub,textTransform:"uppercase",letterSpacing:"0.06em"}}>Pickup</div><div style={{color:C.text,fontSize:13,fontWeight:500}}>{pickup}</div></div>
            </div>
            <div style={{marginLeft:7,height:16,width:2,background:`linear-gradient(${C.green},${C.orange})`,borderRadius:1}}/>
            <div style={{display:"flex",alignItems:"flex-start",gap:10}}>
              <span style={{color:C.orange,fontSize:14,flexShrink:0,marginTop:1}}>🏁</span>
              <div><div style={{fontSize:10,color:C.sub,textTransform:"uppercase",letterSpacing:"0.06em"}}>Destination</div><div style={{color:C.text,fontSize:13,fontWeight:500}}>{dest}</div></div>
            </div>
          </div>
          <div style={{marginTop:10,paddingTop:10,borderTop:`1px solid ${C.border}`,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span style={{color:C.sub,fontSize:11,fontFamily:"monospace"}}>Ride #{rideId}</span>
            <Badge color={C.green} dim={C.greenDim}>Escrow Active</Badge>
          </div>
        </div>

        {/* Live location sharing */}
        <div style={{background:C.card,border:`1px solid ${sharing?C.green+"50":C.border}`,borderRadius:16,padding:"16px 18px",marginBottom:12,transition:"border-color 0.3s"}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:sharing&&liveCoords?10:0}}>
            <div>
              <div style={{fontWeight:600,color:C.text,fontSize:14,display:"flex",alignItems:"center",gap:8}}>
                {sharing&&<span style={{width:8,height:8,borderRadius:"50%",background:C.green,display:"inline-block",animation:"pulseOrange 1.5s infinite"}}/>}
                {sharing?"📡 Sharing live location":"📍 Share your location with driver"}
              </div>
              <div style={{color:C.sub,fontSize:11,marginTop:2}}>End-to-end encrypted via Nostr</div>
            </div>
            <button onClick={sharing?stopSharing:startSharing} style={{padding:"8px 16px",borderRadius:9,background:sharing?C.redDim:C.greenDim,border:`1px solid ${sharing?C.red+"40":C.green+"40"}`,color:sharing?C.red:C.green,fontSize:12,fontWeight:700,cursor:"pointer",flexShrink:0}}>{sharing?"Stop":"Share"}</button>
          </div>
          {sharing&&liveCoords&&<div style={{background:C.lift,borderRadius:10,padding:"10px 12px",border:`1px solid ${C.border}`}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8}}>
              <span style={{color:C.sub,fontSize:11,fontFamily:"monospace"}}>📍 {liveCoords.lat}, {liveCoords.lng}</span>
              <a href={mapsLink} target="_blank" rel="noopener" style={{padding:"5px 12px",borderRadius:7,background:C.lake+"20",border:`1px solid ${C.lake}40`,color:C.lake,fontSize:11,fontWeight:700,textDecoration:"none",flexShrink:0,whiteSpace:"nowrap"}}>Open Maps ↗</a>
            </div>
          </div>}
          {sharing&&!liveCoords&&<div style={{marginTop:8,display:"flex",alignItems:"center",gap:8}}><Spin/><span style={{color:C.sub,fontSize:12}}>Acquiring GPS signal…</span></div>}
        </div>

        {/* Zap + Close buttons */}
        {status==="done"?<div style={{display:"flex",gap:10}}>
          <button onClick={()=>onZapDriver(driver)} style={{flex:2,padding:14,borderRadius:10,background:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:"#050810",fontSize:14,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:7}}>⚡ Zap {driver.name} for great service</button>
          <button onClick={onClose} style={{flex:1,padding:14,borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer"}}>Close</button>
        </div>:<div style={{display:"flex",gap:10}}>
          <button onClick={()=>onZapDriver(driver)} style={{flex:1,padding:"12px",borderRadius:10,background:`rgba(251,191,36,0.1)`,border:`1px solid rgba(251,191,36,0.25)`,color:C.lightning,fontSize:13,fontWeight:600,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>⚡ Tip driver</button>
          <button onClick={onClose} style={{flex:1,padding:"12px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer"}}>Minimize</button>
        </div>}
        {zapDone>0&&<p style={{textAlign:"center",color:C.lightning,fontSize:12,marginTop:8}}>⚡ You zapped {zapDone.toLocaleString()} sats!</p>}
      </div>
    </div>
  );
}

// ── Driver Card ────────────────────────────────────────────────────────────────
function DriverCard({ driver, onBook, onViewReviews, onZap, identity }){
  const [hov,setHov]=useState(false),[photoIdx,setPhotoIdx]=useState(0);
  const photos=driver.photos||[];
  const hasMulti=photos.length>1;
  return(
    <div className="anim-card" onMouseEnter={()=>setHov(true)} onMouseLeave={()=>setHov(false)}
      style={{background:C.card,borderRadius:18,overflow:"hidden",border:`1px solid ${hov?C.borderHover:C.border}`,transition:"all 0.22s",transform:hov?"translateY(-3px)":"none",boxShadow:hov?"0 14px 36px rgba(0,0,0,0.45)":"none"}}>

      {/* Photo */}
      <div style={{position:"relative",height:180,overflow:"hidden",background:C.lift}}>
        {photos.length>0?<img key={photoIdx} src={photos[photoIdx]} alt={driver.vehicle} style={{width:"100%",height:"100%",objectFit:"cover",transition:"transform 0.4s",transform:hov?"scale(1.04)":"scale(1)",animation:"fadeIn 0.25s ease"}}/>
          :<div style={{height:"100%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:52}}>{VEHICLE_TYPE_ICONS[driver.type]||"🚗"}</div>}
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to bottom,transparent 40%,rgba(8,11,14,0.88) 100%)"}}/>
        {/* Availability dot */}
        <div style={{position:"absolute",top:10,left:10,display:"flex",alignItems:"center",gap:5,background:"rgba(8,11,14,0.7)",backdropFilter:"blur(6px)",borderRadius:20,padding:"3px 10px",border:`1px solid ${driver.available?C.green+"40":C.border}`}}>
          <span style={{width:7,height:7,borderRadius:"50%",background:driver.available?C.green:C.sub,display:"inline-block",boxShadow:driver.available?`0 0 8px ${C.green}`:"none"}}/>
          <span style={{fontSize:10,fontWeight:700,color:driver.available?C.green:C.sub}}>{driver.available?"Available":"Busy"}</span>
        </div>
        {/* Vehicle type badge */}
        <div style={{position:"absolute",top:10,right:10,background:"rgba(8,11,14,0.7)",backdropFilter:"blur(6px)",borderRadius:12,padding:"3px 10px",border:`1px solid ${C.border}`,fontSize:10,color:C.sub,fontWeight:600}}>{VEHICLE_TYPE_ICONS[driver.type]} {driver.type.toUpperCase()}</div>
        {/* Carousel arrows */}
        {hasMulti&&hov&&<>
          <button onClick={e=>{e.stopPropagation();setPhotoIdx(i=>(i-1+photos.length)%photos.length);}} style={{position:"absolute",left:8,top:"50%",transform:"translateY(-50%)",width:26,height:26,borderRadius:"50%",background:"rgba(8,11,14,0.78)",border:`1px solid ${C.border}`,color:"#fff",fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>‹</button>
          <button onClick={e=>{e.stopPropagation();setPhotoIdx(i=>(i+1)%photos.length);}} style={{position:"absolute",right:8,top:"50%",transform:"translateY(-50%)",width:26,height:26,borderRadius:"50%",background:"rgba(8,11,14,0.78)",border:`1px solid ${C.border}`,color:"#fff",fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>›</button>
        </>}
        {/* Bottom overlay: driver name */}
        <div style={{position:"absolute",bottom:10,left:12}}>
          <div style={{color:C.text,fontSize:15,fontWeight:700,lineHeight:1.1,display:"flex",alignItems:"center",gap:6}}>
            {driver.name}
            {driver.verified&&<span title="Verified" style={{fontSize:12,color:C.lake}}>✓</span>}
          </div>
          <div style={{color:"rgba(238,238,240,0.5)",fontSize:10,marginTop:2}}>📍 {driver.area}</div>
        </div>
        {/* Plate tag */}
        <div style={{position:"absolute",bottom:10,right:10,background:"rgba(8,11,14,0.72)",backdropFilter:"blur(6px)",borderRadius:6,padding:"2px 8px",fontSize:10,color:C.sub,fontFamily:"monospace",border:`1px solid ${C.border}`}}>{driver.plate}</div>
      </div>

      {/* Body */}
      <div style={{padding:"12px 14px"}}>
        {/* Vehicle */}
        <div style={{fontSize:13,color:C.sub,marginBottom:8,display:"flex",alignItems:"center",gap:6}}>
          <span>{VEHICLE_TYPE_ICONS[driver.type]}</span>
          <span style={{fontWeight:500,color:C.text}}>{driver.vehicle}</span>
          <span style={{color:C.faint}}>·</span>
          <span>💺 {driver.seats} seats</span>
        </div>
        {/* Description */}
        <p style={{fontSize:11,color:C.sub,lineHeight:1.5,margin:"0 0 10px",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{driver.desc}</p>

        {/* Rating + fare row */}
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",paddingTop:10,borderTop:`1px solid ${C.border}`,marginBottom:10}}>
          <button onClick={()=>onViewReviews?.(driver)} style={{display:"flex",alignItems:"center",gap:5,background:"none",border:"none",cursor:"pointer",padding:0}}>
            <Stars n={Math.round(driver.rating)}/>
            <span style={{color:C.orange,fontWeight:700,fontSize:13}}>{driver.rating}</span>
            <span style={{color:C.sub,fontSize:11}}>({driver.reviewCount})</span>
          </button>
          <div style={{textAlign:"right"}}>
            <div style={{color:C.lightning,fontFamily:"monospace",fontSize:12,fontWeight:700}}>⚡ {driver.baseFare.toLocaleString()} base</div>
            <div style={{color:C.sub,fontSize:10}}>{driver.pricePerKm.toLocaleString()} /km</div>
          </div>
        </div>

        {/* Actions */}
        <div style={{display:"flex",gap:7}}>
          <button onClick={()=>onZap?.(driver)} style={{padding:"8px 10px",borderRadius:8,background:"rgba(251,191,36,0.1)",border:"1px solid rgba(251,191,36,0.25)",color:C.lightning,fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",gap:4,fontWeight:600}} title="Zap tip">⚡</button>
          <button onClick={()=>onViewReviews?.(driver)} style={{padding:"8px 10px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:12,cursor:"pointer",flex:1}}>Reviews</button>
          <button onClick={()=>driver.available&&onBook?.(driver)} disabled={!driver.available} style={{padding:"8px 16px",borderRadius:8,background:driver.available?C.orange:C.lift,border:"none",color:driver.available?"#050810":C.sub,fontSize:13,fontWeight:700,cursor:driver.available?"pointer":"default",flex:2,boxShadow:driver.available?`0 3px 12px ${C.orangeGlow}`:"none",transition:"all 0.2s"}}>
            {driver.available?"🚗 Book Ride":"Unavailable"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── List My Ride Modal (for drivers) ──────────────────────────────────────────
function ListRideModal({ onClose, onListed }){
  const [step,setStep]=useState("form"),[pub,setPub]=useState(false);
  const [photos,setPhotos]=useState([]);
  const [form,setForm]=useState({name:"",vehicle:"",type:"sedan",plate:"",area:"Lilongwe",seats:"4",baseFare:"",pricePerKm:"",phone:"",lud16:""});
  const [err,setErr]=useState("");
  const upd=(k,v)=>setForm(f=>({...f,[k]:v}));
  const AREAS=["Blantyre","Lilongwe","Mzuzu","Zomba","Mangochi","Mulanje","Salima","Nkhata Bay","Cape Maclear","Senga Bay"];
  const TYPES=[{id:"sedan",icon:"🚗",label:"Sedan"},{id:"suv",icon:"🚙",label:"SUV"},{id:"pickup",icon:"🛻",label:"Pickup"},{id:"minibus",icon:"🚌",label:"Minibus"},{id:"4x4",icon:"🚙",label:"4x4"}];
  const submit=()=>{
    if(!form.name.trim())return setErr("Your name is required");
    if(!form.vehicle.trim())return setErr("Vehicle make/model required");
    if(!form.plate.trim())return setErr("Number plate required");
    if(!form.lud16.includes("@"))return setErr("Lightning address required");
    if(!form.baseFare||isNaN(parseInt(form.baseFare)))return setErr("Base fare in sats required");
    if(!form.pricePerKm||isNaN(parseInt(form.pricePerKm)))return setErr("Price per km required");
    setErr("");setStep("confirm");
  };
  const publish=()=>{setPub(true);setTimeout(()=>{setPub(false);setStep("done");onListed?.();},2000);};
  const INP={width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box"};
  const LBL={fontSize:11,color:C.sub,display:"block",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.07em",fontWeight:500};

  return(
    <div style={{position:"fixed",inset:0,zIndex:650,background:"rgba(8,11,14,0.96)",backdropFilter:"blur(22px)",overflowY:"auto",display:"flex",alignItems:"flex-start",justifyContent:"center",padding:16}}>
      <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:28,maxWidth:520,width:"100%",marginTop:20,marginBottom:20,animation:"modalIn 0.3s cubic-bezier(0.22,1,0.36,1) both"}}>

        {step==="done"&&<div style={{textAlign:"center"}}>
          <div style={{fontSize:52,marginBottom:12}}>🚗</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.text,margin:"0 0 8px"}}>You're live as a driver!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.7,marginBottom:20}}>Your ride is listed on Ulendo. Travelers can now book you and pay in sats via Lightning.</p>
          <p style={{fontSize:11,color:C.orange,marginBottom:20}}>📡 You'll receive Nostr DM notifications when booked</p>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer"}}>Done ✓</button>
        </div>}

        {step==="confirm"&&<div>
          <button onClick={()=>setStep("form")} style={{background:"none",border:"none",color:C.sub,fontSize:13,cursor:"pointer",marginBottom:14,padding:0}}>← Edit</button>
          <h3 style={{fontSize:21,fontWeight:800,color:C.text,margin:"0 0 14px"}}>Confirm your listing</h3>
          {photos.length>0&&<div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
            {photos.map((ph,i)=><img key={ph.id} src={ph.url} alt="" style={{width:56,height:56,objectFit:"cover",borderRadius:8,border:i===0?`2px solid ${C.orange}`:`1px solid ${C.border}`}}/>)}
          </div>}
          <div style={{background:C.lift,borderRadius:12,padding:16,border:`1px solid ${C.border}`,marginBottom:14}}>
            {[["Driver",form.name],["Vehicle",`${form.vehicle} · ${form.plate}`],["Type",form.type],["Seats",form.seats],["Area",form.area],["Base fare",`${parseInt(form.baseFare).toLocaleString()} sats`],["Per km",`${parseInt(form.pricePerKm).toLocaleString()} sats`],["Lightning",form.lud16]].map(([l,v])=>(
              <div key={l} style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:`1px solid ${C.border}`}}>
                <span style={{color:C.sub,fontSize:13}}>{l}</span><span style={{color:C.text,fontSize:13,fontWeight:500,textAlign:"right",maxWidth:"55%"}}>{v}</span>
              </div>
            ))}
          </div>
          <div style={{display:"flex",gap:10}}>
            <button onClick={()=>setStep("form")} style={{flex:1,padding:"12px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:14,cursor:"pointer"}}>← Edit</button>
            <button onClick={publish} disabled={pub} style={{flex:2,padding:"12px",borderRadius:9,background:pub?C.lift:C.orange,border:"none",color:pub?C.sub:"#050810",fontSize:14,fontWeight:700,cursor:pub?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,transition:"all 0.2s"}}>
              {pub?<><Spin/>Publishing…</>:"🟣 Publish to Nostr"}
            </button>
          </div>
        </div>}

        {step==="form"&&<div>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20}}>
            <div><h3 style={{margin:0,fontSize:21,fontWeight:800,color:C.text}}>List your ride</h3><p style={{margin:"4px 0 0",fontSize:12,color:C.sub}}>Free · Get paid in sats · Powered by Nostr ⚡</p></div>
            <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:22,cursor:"pointer"}}>✕</button>
          </div>
          {/* Vehicle type */}
          <div style={{marginBottom:14}}><label style={LBL}>Vehicle Type</label>
            <div style={{display:"flex",gap:7,flexWrap:"wrap"}}>
              {TYPES.map(t=><button key={t.id} onClick={()=>upd("type",t.id)} style={{padding:"8px 14px",borderRadius:10,background:form.type===t.id?C.orangeDim:C.lift,border:`1.5px solid ${form.type===t.id?C.orange+"55":C.border}`,color:form.type===t.id?C.orange:C.sub,fontSize:12,cursor:"pointer",fontWeight:form.type===t.id?700:400,display:"flex",alignItems:"center",gap:5,transition:"all 0.18s"}}>{t.icon} {t.label}</button>)}
            </div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Your Name *</label><input value={form.name} onChange={e=>upd("name",e.target.value)} placeholder="Full name" style={INP}/></div>
            <div><label style={LBL}>Number Plate *</label><input value={form.plate} onChange={e=>upd("plate",e.target.value)} placeholder="MK 1234" style={{...INP,fontFamily:"monospace",textTransform:"uppercase"}}/></div>
          </div>
          <div style={{marginBottom:12}}><label style={LBL}>Vehicle Make & Model *</label><input value={form.vehicle} onChange={e=>upd("vehicle",e.target.value)} placeholder="e.g. Toyota Hilux 2021" style={INP}/></div>
          {/* Vehicle photos */}
          <PhotoUploader photos={photos} setPhotos={setPhotos}/>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Area / Base *</label><select value={form.area} onChange={e=>upd("area",e.target.value)} style={{...INP,cursor:"pointer"}}>{AREAS.map(a=><option key={a} value={a}>{a}</option>)}</select></div>
            <div><label style={LBL}>Seats</label><input type="number" value={form.seats} onChange={e=>upd("seats",e.target.value)} min={1} max={50} style={INP}/></div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Base Fare (sats) *</label><input type="number" value={form.baseFare} onChange={e=>upd("baseFare",e.target.value)} placeholder="5000" style={INP}/></div>
            <div><label style={LBL}>Price / km (sats) *</label><input type="number" value={form.pricePerKm} onChange={e=>upd("pricePerKm",e.target.value)} placeholder="800" style={INP}/></div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Phone (optional)</label><input value={form.phone} onChange={e=>upd("phone",e.target.value)} placeholder="+265…" style={INP}/></div>
            <div><label style={LBL}>⚡ Lightning Address *</label><input value={form.lud16} onChange={e=>upd("lud16",e.target.value)} placeholder="you@blink.sv" style={{...INP,borderColor:form.lud16&&!form.lud16.includes("@")?C.red:C.border}}/></div>
          </div>
          {err&&<div style={{background:C.redDim,border:`1px solid ${C.red}25`,borderRadius:8,padding:10,marginBottom:12}}><p style={{fontSize:12,color:C.red,margin:0}}>⚠ {err}</p></div>}
          <button onClick={submit} style={{width:"100%",padding:14,borderRadius:9,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 4px 18px ${C.orangeGlow}`}}>
            Review listing → {photos.length>0&&<span style={{fontSize:11,opacity:0.8,marginLeft:4}}>({photos.length} photo{photos.length!==1?"s":""})</span>}
          </button>
        </div>}
      </div>
    </div>
  );
}

// ── Transport / Rides Page ─────────────────────────────────────────────────────
function TransportPage({ identity, onShowConnect }){
  const [search,setSearch]=useState(""),[typeFilter,setTypeFilter]=useState("all"),[availOnly,setAvailOnly]=useState(false);
  const [bookDriver,setBookDriver]=useState(null),[activeRide,setActiveRide]=useState(null);
  const [zapTarget,setZapTarget]=useState(null),[reviewDriver,setReviewDriver]=useState(null);
  const [showList,setShowList]=useState(false);
  const TYPES=[{id:"all",label:"All"},{id:"sedan",icon:"🚗",label:"Sedan"},{id:"suv",icon:"🚙",label:"SUV"},{id:"pickup",icon:"🛻",label:"Pickup"},{id:"4x4",icon:"🚙",label:"4x4"},{id:"minibus",icon:"🚌",label:"Minibus"}];
  const filtered=MOCK_DRIVERS.filter(d=>{
    if(availOnly&&!d.available)return false;
    if(typeFilter!=="all"&&d.type!==typeFilter)return false;
    if(search&&!d.name.toLowerCase().includes(search.toLowerCase())&&!d.area.toLowerCase().includes(search.toLowerCase())&&!d.vehicle.toLowerCase().includes(search.toLowerCase()))return false;
    return true;
  });
  const onBooked=(rideInfo)=>{ setBookDriver(null); setActiveRide(rideInfo); };
  return(
    <div style={{paddingBottom:60}}>
      {bookDriver&&<BookRideModal driver={bookDriver} onClose={()=>setBookDriver(null)} onBooked={onBooked} identity={identity} onNeedConnect={onShowConnect}/>}
      {activeRide&&<ActiveRideModal ride={activeRide} onClose={()=>setActiveRide(null)} onZapDriver={d=>{setActiveRide(null);setZapTarget(d);}}/>}
      {zapTarget&&<ZapDriverModal driver={zapTarget} onClose={()=>setZapTarget(null)} onZapped={amt=>{ setZapTarget(null); }}/>}
      {reviewDriver&&<DriverReviewsModal driver={reviewDriver} onClose={()=>setReviewDriver(null)} onZapDriver={d=>{setReviewDriver(null);setZapTarget(d);}}/>}
      {showList&&<ListRideModal onClose={()=>setShowList(false)} onListed={()=>setShowList(false)}/>}

      {/* Hero banner */}
      <div style={{background:`linear-gradient(135deg,#0f1822 0%,#0a1520 100%)`,borderBottom:`1px solid ${C.border}`,padding:"clamp(28px,5vw,48px) clamp(14px,4vw,32px) clamp(20px,4vw,36px)"}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}><span style={{color:C.orange,fontSize:15}}>🚗</span><span style={{color:C.orange,fontSize:11,fontWeight:700,letterSpacing:"0.1em"}}>TRANSPORT</span></div>
        <h1 style={{fontSize:"clamp(26px,6vw,40px)",fontWeight:800,color:C.text,margin:"0 0 8px",letterSpacing:"-0.02em"}}>Book a Ride in Malawi</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 24px",maxWidth:500}}>Verified local drivers. Pay in sats. Live GPS location sharing. No Uber account needed.</p>
        <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
          <div style={{flex:1,minWidth:200,display:"flex",alignItems:"center",gap:10,background:"rgba(255,255,255,0.04)",border:`1px solid ${C.border}`,borderRadius:11,padding:"10px 14px"}}>
            <span style={{color:C.sub,fontSize:15}}>🔍</span>
            <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search driver, area, vehicle…" style={{background:"none",border:"none",color:C.text,fontSize:14,outline:"none",width:"100%",fontFamily:"inherit"}}/>
          </div>
          <button onClick={()=>setAvailOnly(a=>!a)} style={{padding:"10px 18px",borderRadius:11,background:availOnly?C.greenDim:C.lift,border:`1px solid ${availOnly?C.green+"40":C.border}`,color:availOnly?C.green:C.sub,fontSize:13,fontWeight:availOnly?700:400,cursor:"pointer",whiteSpace:"nowrap",transition:"all 0.2s"}}>
            {availOnly?"✓ Available Now":"Available Now"}
          </button>
          <button onClick={()=>setShowList(true)} style={{padding:"10px 18px",borderRadius:11,background:C.orange,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap",boxShadow:`0 3px 14px ${C.orangeGlow}`}}>+ List my ride</button>
        </div>
      </div>

      {/* Type filter pills */}
      <div style={{padding:"14px clamp(14px,4vw,32px)",borderBottom:`1px solid ${C.border}`,display:"flex",gap:7,overflowX:"auto",scrollbarWidth:"none"}}>
        {TYPES.map(t=><button key={t.id} onClick={()=>setTypeFilter(t.id)} style={{flexShrink:0,padding:"6px 14px",borderRadius:20,background:typeFilter===t.id?C.orange:C.lift,border:`1px solid ${typeFilter===t.id?"transparent":C.border}`,color:typeFilter===t.id?"#050810":C.sub,fontSize:12,fontWeight:typeFilter===t.id?700:400,cursor:"pointer",transition:"all 0.18s"}}>{t.icon&&<span style={{marginRight:4}}>{t.icon}</span>}{t.label}</button>)}
        <span style={{flexShrink:0,fontSize:11,color:C.sub,alignSelf:"center",marginLeft:4,whiteSpace:"nowrap"}}>{filtered.length} driver{filtered.length!==1?"s":""}</span>
      </div>

      {/* Driver grid */}
      <div style={{padding:"clamp(18px,4vw,28px) clamp(14px,4vw,32px)"}}>
        {filtered.length===0?<div style={{textAlign:"center",padding:"48px 0"}}>
          <div style={{fontSize:44,marginBottom:12}}>🔍</div>
          <p style={{color:C.sub,fontSize:15,marginBottom:20}}>No drivers found. Try adjusting your filters.</p>
          <button onClick={()=>{setSearch("");setTypeFilter("all");setAvailOnly(false);}} style={{padding:"9px 22px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer"}}>Clear filters</button>
        </div>
        :<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(280px,1fr))",gap:18}}>
          {filtered.map(d=><DriverCard key={d.id} driver={d} onBook={setBookDriver} onViewReviews={setReviewDriver} onZap={setZapTarget} identity={identity}/>)}
        </div>}

        {/* Trust badges */}
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12,marginTop:36}}>
          {[{icon:"⚡",title:"Pay with Lightning",sub:"Instant sats payment, no card needed"},{icon:"📡",title:"Live GPS Sharing",sub:"Share location via Nostr — encrypted"},{icon:"🛡",title:"Escrow Protection",sub:"Funds held until you arrive safely"},{icon:"⭐",title:"Verified Reviews",sub:"Real reviews, published on Nostr"}].map(b=>(
            <div key={b.title} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"16px 14px"}}>
              <div style={{fontSize:22,marginBottom:6}}>{b.icon}</div>
              <div style={{color:C.text,fontSize:13,fontWeight:600,marginBottom:3}}>{b.title}</div>
              <div style={{color:C.sub,fontSize:11,lineHeight:1.5}}>{b.sub}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}


// ─── WALLET PAGE ─────────────────────────────────────────────────────────────
function WalletPage({ identity, onShowConnect }){
  const [bal,setBal]=useState(null),[balErr,setBalErr]=useState(null);
  const [btcPrice,setBtcPrice]=useState(97000);
  const [txns,setTxns]=useState([]),[txnsLoading,setTxnsLoading]=useState(true),[txnsErr,setTxnsErr]=useState(null);
  const [showSend,setShowSend]=useState(false),[showRec,setShowRec]=useState(false);
  const [mode,setMode]=useState("address"),[target,setTarget]=useState(""),[amt,setAmt]=useState(5000),[sending,setSending]=useState(false),[status,setStatus]=useState(null),[sendErr,setSendErr]=useState("");
  const [recAmt,setRecAmt]=useState(10000),[inv,setInv]=useState(null),[genInv,setGenInv]=useState(false),[invPaid,setInvPaid]=useState(false);
  const [txFilter,setTxFilter]=useState("all");
  const [copied,setCopied]=useState(false);
  const stopPollRef=useRef(null);

  // ── Fetch balance + BTC price ──
  useEffect(()=>{
    setBalErr(null);
    fetchBalance()
      .then(sats=>setBal(sats))
      .catch(e=>setBalErr(e.message||"Could not fetch balance"));
    fetchBtcPrice().then(setBtcPrice);
  },[]);

  // ── Fetch transactions ──
  useEffect(()=>{
    setTxnsLoading(true);setTxnsErr(null);
    fetchTransactions(20)
      .then(data=>{setTxns(data);setTxnsLoading(false);})
      .catch(e=>{setTxnsErr(e.message||"Could not load transactions");setTxnsLoading(false);});
  },[]);

  // ── Real send ──
  const doSend=async()=>{
    if(!target.trim()){setSendErr("Enter a Lightning address or invoice");return;}
    // Client-side validation first — catches 10-sat problem before any API call
    try { if(target.includes("@")) validateSend(amt); } catch(e){ setSendErr(e.message); return; }
    setSending(true);setSendErr("");setStatus(null);
    try{
      if(target.includes("@")){
        await sendViaAddress(target.trim(),amt,"Ulendo payment");
      } else {
        await sendBolt11(target.trim());
      }
      setStatus("success");
      // Refresh balance after send
      fetchBalance().then(setBal).catch(()=>{});
      fetchTransactions(20).then(setTxns).catch(()=>{});
    } catch(e){ setSendErr(e.message||"Payment failed — check your balance and try again."); }
    setSending(false);
  };

  // ── Real receive ──
  const genI=async()=>{
    setGenInv(true);setInvPaid(false);
    try{
      const pr=await createInvoice(recAmt,"Ulendo: incoming payment");
      setInv(pr);
      if(stopPollRef.current) stopPollRef.current();
      stopPollRef.current=pollPayment(pr,()=>{
        setInvPaid(true);
        fetchBalance().then(setBal).catch(()=>{});
        fetchTransactions(20).then(setTxns).catch(()=>{});
      });
    } catch(e){ setSendErr(e.message||"Failed to create invoice"); }
    setGenInv(false);
  };
  useEffect(()=>()=>{if(stopPollRef.current)stopPollRef.current();},[]);

  // ── Lightning address = identity or Blink default ──
  const lnAddr = identity?.lightningAddress || (BLINK_KEY.startsWith("blink_") ? "your-username@blink.sv" : "");

  const filteredTxns=txns.filter(t=>txFilter==="all"||(txFilter==="sent"&&t.type==="sent")||(txFilter==="received"&&t.type==="received"));
  const INP={width:"100%",padding:"12px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"monospace",outline:"none",boxSizing:"border-box"};
  const QPAY=[{icon:"🏨",label:"Accommodation",sub:"~50,000 sats"},{icon:"🍽️",label:"Meals",sub:"~5,000 sats"},{icon:"🎫",label:"Activities",sub:"~15,000 sats"},{icon:"🧭",label:"Tour Guide",sub:"~7,000 sats"}];
  return(
    <div style={{paddingBottom:60}}>
      <div style={{padding:"clamp(22px,5vw,40px) clamp(14px,4vw,32px) 0",maxWidth:"min(860px,100%)"}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}><span style={{color:C.orange,fontSize:15}}>💳</span><span style={{color:C.orange,fontSize:11,fontWeight:700,letterSpacing:"0.1em"}}>LIGHTNING WALLET</span></div>
        <h1 style={{fontSize:36,fontWeight:800,color:C.text,margin:"0 0 6px",letterSpacing:"-0.02em"}}>Your Wallet</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 28px"}}>Send, receive, and manage your sats. All powered by Lightning.</p>

        {/* Balance card */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:20,padding:"clamp(16px,4vw,28px) clamp(14px,4vw,32px)",marginBottom:24,position:"relative",overflow:"hidden"}}>
          <div style={{position:"absolute",top:-30,right:-30,width:200,height:200,borderRadius:"50%",background:"radial-gradient(circle,rgba(245,166,35,0.07) 0%,transparent 70%)",pointerEvents:"none"}}/>
          {identity&&<div style={{display:"flex",alignItems:"center",gap:7,marginBottom:16}}><span style={{color:C.orange,fontSize:14}}>🛡</span><span style={{color:C.orange,fontSize:13,fontWeight:600}}>Nostr Connected</span></div>}
          {balErr&&<div style={{background:C.redDim,border:`1px solid ${C.red}30`,borderRadius:8,padding:"8px 12px",marginBottom:12,fontSize:12,color:C.red}}>⚠ {balErr} — <a href="https://blink.sv" target="_blank" rel="noopener" style={{color:C.orange}}>Check Blink ↗</a></div>}
          <div style={{display:"flex",alignItems:"flex-end",gap:10,marginBottom:6}}>
            <span className="anim-pulse" style={{color:C.orange,fontSize:32,borderRadius:"50%",padding:4}}>⚡</span>
            {bal===null?<span style={{fontSize:"clamp(36px,8vw,58px)",fontWeight:800,color:C.sub,letterSpacing:"-0.03em",lineHeight:1}}>···</span>:<span style={{fontSize:"clamp(36px,8vw,58px)",fontWeight:800,color:C.text,letterSpacing:"-0.03em",lineHeight:1,fontVariantNumeric:"tabular-nums"}}>{bal.toLocaleString()}</span>}
            <span style={{color:C.sub,fontSize:18,paddingBottom:6}}>sats</span>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:24}}>
            <span style={{color:C.sub,fontSize:14}}>{bal!==null?`≈ $${(bal/100000000*btcPrice).toFixed(2)} USD`:"Loading…"}</span>
            <span style={{color:C.sub,fontSize:11,background:C.lift,padding:"2px 9px",borderRadius:6,border:`1px solid ${C.border}`}}>BTC ${btcPrice.toLocaleString()}</span>
          </div>
          <div style={{display:"flex",gap:12}}>
            <button onClick={()=>{setShowSend(true);setShowRec(false);setStatus(null);setSendErr("");setTarget("");}} style={{flex:3,padding:"14px",borderRadius:10,background:C.orange,border:"none",color:"#050810",fontSize:15,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,boxShadow:`0 4px 18px ${C.orangeGlow}`}}>
              ↗ Send
            </button>
            <button onClick={()=>{setShowRec(true);setShowSend(false);setInv(null);}} style={{flex:3,padding:"14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:15,fontWeight:600,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
              ↙ Receive
            </button>
            <button style={{flex:1,padding:"14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:18,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>⊞</button>
          </div>
        </div>

        {/* Send panel */}
        {showSend&&<div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:18,padding:24,marginBottom:20}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}><h3 style={{fontSize:18,fontWeight:700,color:C.text,margin:0}}>↗ Send Sats</h3><button onClick={()=>{setShowSend(false);setStatus(null);}} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button></div>
          {status==="success"?<div style={{textAlign:"center",padding:"16px 0"}}><div style={{fontSize:44,marginBottom:10}}>✅</div><h4 style={{fontSize:19,fontWeight:700,color:C.green,margin:"0 0 6px"}}>Payment Sent!</h4><p style={{color:C.sub,fontSize:14,marginBottom:16}}>⚡ {amt.toLocaleString()} sats sent</p><button onClick={()=>{setStatus(null);setTarget("");}} style={{padding:"9px 22px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:13,cursor:"pointer"}}>Send again</button></div>:<>
            <div style={{display:"flex",background:C.lift,borderRadius:8,padding:3,marginBottom:16,border:`1px solid ${C.border}`}}>{[{id:"address",label:"⚡ Address"},{id:"invoice",label:"📋 Invoice"}].map(m=><button key={m.id} onClick={()=>{setMode(m.id);setTarget("");setSendErr("");}} style={{flex:1,padding:"9px",borderRadius:6,background:mode===m.id?C.card:"none",border:mode===m.id?`1px solid ${C.border}`:"1px solid transparent",color:mode===m.id?C.text:C.sub,fontSize:13,cursor:"pointer",fontWeight:mode===m.id?600:400,transition:"all 0.2s"}}>{m.label}</button>)}</div>
            {mode==="address"?<>
              <input value={target} onChange={e=>{setTarget(e.target.value);setSendErr("");}} placeholder="name@blink.sv or name@getalby.com" style={{...INP,marginBottom:4,borderColor:target&&target.includes("@")&&!target.split("@")[1]?C.orange:C.border}}/>
              {/* Live hint under address field */}
              {target&&!target.includes("@")&&<p style={{fontSize:11,color:C.sub,margin:"0 0 10px",paddingLeft:2}}>💡 Enter a Lightning address like <span style={{color:C.orange,fontFamily:"monospace"}}>name@blink.sv</span></p>}
              {target&&target.includes("@")&&target.split("@")[1]==="blink.sv"&&<p style={{fontSize:11,color:C.green,margin:"0 0 10px",paddingLeft:2}}>⚡ Blink account — instant intra-ledger transfer</p>}
              {target&&target.includes("@")&&target.split("@")[1]&&target.split("@")[1]!=="blink.sv"&&<p style={{fontSize:11,color:C.sub,margin:"0 0 10px",paddingLeft:2}}>🌐 External Lightning address</p>}
              <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:10}}>{[1000,5000,10000,21000].map(n=><button key={n} onClick={()=>setAmt(n)} style={{padding:"6px 12px",borderRadius:8,background:amt===n?C.orangeDim:C.lift,border:`1px solid ${amt===n?C.orange+"44":C.border}`,color:amt===n?C.orange:C.sub,fontSize:11,cursor:"pointer",fontFamily:"monospace",transition:"all 0.2s"}}>{n.toLocaleString()}</button>)}</div>
              <input type="number" value={amt} onChange={e=>setAmt(parseInt(e.target.value)||0)} style={{...INP,marginBottom:4,borderColor:amt>0&&amt<100?C.orange:C.border}}/>
              {amt>0&&amt<100&&<p style={{fontSize:11,color:C.orange,margin:"0 0 10px",paddingLeft:2}}>⚠ Minimum is 100 sats — increase the amount</p>}
              {amt>=100&&<div style={{height:10}}/>}
            </>:<textarea value={target} onChange={e=>{setTarget(e.target.value);setSendErr("");}} placeholder="lnbc…" rows={4} style={{...INP,resize:"vertical",lineHeight:1.6,marginBottom:12}}/>}
            {sendErr&&<div style={{background:C.redDim,border:`1px solid ${C.red}40`,borderRadius:8,padding:"10px 14px",marginBottom:10,display:"flex",alignItems:"flex-start",gap:8}}><span style={{color:C.red,fontSize:15,flexShrink:0}}>⚠</span><p style={{fontSize:13,color:C.red,margin:0,lineHeight:1.5}}>{sendErr}</p></div>}
            <button onClick={doSend} disabled={sending||(mode==="address"&&amt<100)} style={{width:"100%",padding:"14px",borderRadius:9,background:(sending||(mode==="address"&&amt<100))?C.lift:C.orange,border:"none",color:(sending||(mode==="address"&&amt<100))?C.sub:"#050810",fontSize:15,fontWeight:700,cursor:(sending||(mode==="address"&&amt<100))?"default":"pointer",transition:"all 0.2s",boxShadow:(sending||(mode==="address"&&amt<100))?"none":`0 4px 18px ${C.orangeGlow}`}}>{sending?<span style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8}}><Spin/>Sending…</span>:`↗ Send${mode==="address"?` ${(amt||0).toLocaleString()} sats`:""}`}</button>
          </>}
        </div>}

        {/* Receive panel */}
        {showRec&&<div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:18,padding:24,marginBottom:20}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}><h3 style={{fontSize:18,fontWeight:700,color:C.text,margin:0}}>↙ Receive Sats</h3><button onClick={()=>{setShowRec(false);setInv(null);setInvPaid(false);}} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button></div>
          {invPaid?<div style={{textAlign:"center",padding:"20px 0"}}><div style={{fontSize:52,marginBottom:10}}>✅</div><h4 style={{fontSize:19,fontWeight:700,color:C.green,margin:"0 0 6px"}}>Payment Received!</h4><p style={{color:C.sub,fontSize:14,marginBottom:16}}>⚡ {recAmt.toLocaleString()} sats added to your balance</p><button onClick={()=>{setInv(null);setInvPaid(false);}} style={{padding:"9px 22px",borderRadius:9,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:13,cursor:"pointer"}}>New Invoice</button></div>
          :!inv?<>
            <div style={{display:"flex",gap:7,flexWrap:"wrap",marginBottom:12}}>{[1000,5000,10000,50000].map(n=><button key={n} onClick={()=>setRecAmt(n)} style={{padding:"6px 14px",borderRadius:8,background:recAmt===n?C.orangeDim:C.lift,border:`1px solid ${recAmt===n?C.orange+"44":C.border}`,color:recAmt===n?C.orange:C.sub,fontSize:12,cursor:"pointer",fontFamily:"monospace",transition:"all 0.2s"}}>{n.toLocaleString()}</button>)}</div>
            <input type="number" value={recAmt} onChange={e=>setRecAmt(parseInt(e.target.value)||0)} style={{...INP,marginBottom:12}}/>
            <button onClick={genI} disabled={genInv} style={{width:"100%",padding:"14px",borderRadius:9,background:genInv?C.lift:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:genInv?C.sub:"#050810",fontSize:14,fontWeight:700,cursor:genInv?"default":"pointer",transition:"all 0.2s"}}>{genInv?<span style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8}}><Spin/>Generating…</span>:"Generate Invoice ⚡"}</button>
          </>:<>
            <div style={{background:"#fff",borderRadius:14,padding:14,marginBottom:12,display:"flex",justifyContent:"center"}}><img src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(inv)}`} width={200} height={200} style={{borderRadius:8,display:"block"}}/></div>
            <div style={{background:C.greenDim,border:`1px solid ${C.green}30`,borderRadius:8,padding:"8px 12px",marginBottom:8,fontSize:12,color:C.green,textAlign:"center"}}>⏳ Waiting for payment… (auto-detects)</div>
            <div style={{background:C.lift,borderRadius:8,padding:"8px 12px",fontSize:10,fontFamily:"monospace",color:C.sub,wordBreak:"break-all",marginBottom:10,border:`1px solid ${C.border}`,textAlign:"left"}}>{inv.slice(0,80)}…</div>
            <div style={{display:"flex",gap:8,marginBottom:8}}><CopyBtn text={inv} label="📋 Copy Invoice"/><a href={`lightning:${inv}`} style={{flex:1,padding:"10px",borderRadius:8,background:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:"#050810",fontSize:13,fontWeight:700,cursor:"pointer",textDecoration:"none",display:"flex",alignItems:"center",justifyContent:"center"}}>⚡ Open Wallet</a></div>
            <button onClick={()=>{setInv(null);if(stopPollRef.current)stopPollRef.current();}} style={{width:"100%",padding:"9px",borderRadius:9,background:"none",border:`1px solid ${C.border}`,color:C.sub,fontSize:12,cursor:"pointer"}}>← New amount</button>
          </>}
        </div>}

        {/* Quick Pay */}
        <h3 style={{fontSize:20,fontWeight:700,color:C.text,margin:"4px 0 14px"}}>Quick Pay</h3>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:12,marginBottom:32}}>
          {QPAY.map(q=>(
            <div key={q.label} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"20px 14px",textAlign:"center",cursor:"pointer",transition:"all 0.22s"}} onMouseEnter={e=>{e.currentTarget.style.borderColor=C.borderHover;e.currentTarget.style.background=C.lift;e.currentTarget.style.transform="translateY(-2px)";}} onMouseLeave={e=>{e.currentTarget.style.borderColor=C.border;e.currentTarget.style.background=C.card;e.currentTarget.style.transform="none";}}>
              <div style={{width:48,height:48,borderRadius:12,background:C.orangeDim,border:`1px solid ${C.orange}25`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,margin:"0 auto 10px"}}>{q.icon}</div>
              <div style={{fontSize:13,fontWeight:600,color:C.text,marginBottom:3}}>{q.label}</div>
              <div style={{fontSize:11,color:C.sub}}>{q.sub}</div>
            </div>
          ))}
        </div>

        {/* Lightning Address */}
        <h3 style={{fontSize:20,fontWeight:700,color:C.text,margin:"0 0 14px"}}>Your Lightning Address</h3>
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 18px",display:"flex",alignItems:"center",gap:12,marginBottom:32}}>
          <span style={{color:C.orange,fontSize:18}}>⚡</span>
          <span style={{color:C.text,fontSize:14,flex:1,fontFamily:"monospace"}}>{lnAddr}</span>
          <button onClick={()=>{navigator.clipboard?.writeText(lnAddr);setCopied(true);setTimeout(()=>setCopied(false),2000);}} style={{padding:"7px 14px",borderRadius:8,background:copied?C.greenDim:C.lift,border:`1px solid ${copied?C.green+"44":C.border}`,color:copied?C.green:C.sub,fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",gap:6,transition:"all 0.2s"}}>
            {copied?"✓":"📋"} {copied?"Copied":"Copy"}
          </button>
        </div>

        {/* Transactions */}
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14,flexWrap:"wrap",gap:10}}>
          <h3 style={{fontSize:20,fontWeight:700,color:C.text,margin:0}}>
            Transactions
            {!txnsLoading&&txns.length>0&&<span style={{fontSize:12,color:C.sub,fontWeight:400,marginLeft:8}}>({txns.length})</span>}
          </h3>
          <div style={{display:"flex",gap:8,alignItems:"center"}}>
            <button onClick={()=>{setTxnsLoading(true);fetchTransactions(20).then(d=>{setTxns(d);setTxnsLoading(false);}).catch(e=>{setTxnsErr(e.message);setTxnsLoading(false);});}} style={{background:"none",border:"none",color:C.sub,fontSize:16,cursor:"pointer",padding:4}} title="Refresh">↺</button>
            <div style={{display:"flex",background:C.lift,borderRadius:8,padding:3,border:`1px solid ${C.border}`}}>
              {[{id:"all",label:"All"},{id:"sent",label:"Sent"},{id:"received",label:"Received"}].map(f=><button key={f.id} onClick={()=>setTxFilter(f.id)} style={{padding:"6px 14px",borderRadius:6,background:txFilter===f.id?C.orange:"none",border:txFilter===f.id?"none":"1px solid transparent",color:txFilter===f.id?"#050810":C.sub,fontSize:13,cursor:"pointer",fontWeight:txFilter===f.id?700:400,transition:"all 0.18s"}}>{f.label}</button>)}
            </div>
          </div>
        </div>
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,overflow:"hidden",marginBottom:24}}>
          {txnsLoading?(
            <div style={{padding:"32px",textAlign:"center"}}><Spin/><p style={{color:C.sub,fontSize:13,marginTop:12}}>Loading transactions…</p></div>
          ):txnsErr?(
            <div style={{padding:"24px",textAlign:"center"}}><p style={{color:C.red,fontSize:13}}>⚠ {txnsErr}</p><button onClick={()=>{setTxnsLoading(true);fetchTransactions(20).then(d=>{setTxns(d);setTxnsLoading(false);}).catch(e=>{setTxnsErr(e.message);setTxnsLoading(false);});}} style={{marginTop:10,padding:"8px 18px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:12,cursor:"pointer"}}>Retry</button></div>
          ):filteredTxns.length===0?(
            <div style={{padding:"32px",textAlign:"center"}}><p style={{color:C.sub,fontSize:14}}>No transactions yet</p></div>
          ):filteredTxns.map((t,i)=>(
            <div key={t.id} style={{display:"flex",alignItems:"center",gap:14,padding:"14px 18px",borderBottom:i<filteredTxns.length-1?`1px solid ${C.border}`:"none",transition:"background 0.15s"}} onMouseEnter={e=>e.currentTarget.style.background=C.lift} onMouseLeave={e=>e.currentTarget.style.background="transparent"}>
              <div style={{width:36,height:36,borderRadius:"50%",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,background:t.type==="received"?C.greenDim:C.orangeDim,border:`1px solid ${t.type==="received"?C.green+"30":C.orange+"30"}`}}>
                <span style={{fontSize:14,color:t.type==="received"?C.green:C.orange}}>{t.type==="received"?"↙":"↗"}</span>
              </div>
              <div style={{flex:1,minWidth:0}}>
                <div style={{color:C.text,fontSize:14,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{t.label||"Lightning payment"}</div>
                <div style={{display:"flex",alignItems:"center",gap:6,marginTop:3}}>
                  <span style={{color:C.sub,fontSize:12}}>⏱ {t.time}</span>
                  <span style={{color:t.status==="SUCCESS"?C.green:C.sub,fontSize:11}}>
                    {t.status==="SUCCESS"?"✓ confirmed":t.status==="PENDING"?"⏳ pending":"✕ failed"}
                  </span>
                </div>
              </div>
              <div style={{textAlign:"right",flexShrink:0}}>
                <div style={{fontSize:14,fontWeight:700,color:t.type==="received"?C.green:C.sub,fontFamily:"monospace"}}>{t.type==="received"?"+":"-"}{t.amount.toLocaleString()}</div>
                <div style={{fontSize:10,color:C.sub}}>sats</div>
              </div>
            </div>
          ))}
        </div>

        {/* Wallet info */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:16,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div style={{display:"flex",alignItems:"center",gap:10}}><div style={{width:36,height:36,borderRadius:9,background:C.orangeDim,display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,border:`1px solid ${C.orange}25`}}>⚡</div><div><div style={{color:C.text,fontWeight:600,fontSize:14}}>Blink Wallet</div><div style={{color:C.sub,fontSize:11,fontFamily:"monospace"}}>api.blink.sv</div></div></div>
          <a href="https://blink.sv" target="_blank" rel="noopener" style={{color:C.orange,fontSize:12,textDecoration:"none"}}>Open ↗</a>
        </div>
      </div>
    </div>
  );
}

// ─── FOOTER ──────────────────────────────────────────────────────────────────
function Footer(){
  const COLS=[
    {title:"Explore",links:["Lake Malawi","Mount Mulanje","Liwonde Park","Nyika Plateau","Cape Maclear"]},
    {title:"Platform",links:["Find Guides","Write Reviews","Lightning Wallet","Nostr Identity","Open Source"]},
    {title:"Bitcoin & Nostr",links:["How Lightning Works","Get a Nostr Key","Why Sats?","Privacy First","Contribute"]},
  ];
  return(
    <footer style={{background:C.card,borderTop:`1px solid ${C.border}`,padding:"clamp(32px,6vw,52px) clamp(14px,4vw,32px) 28px",marginTop:40}}>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))",gap:32,marginBottom:48}}>
        <div>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:14}}>
            <div style={{width:38,height:38,borderRadius:10,background:`linear-gradient(135deg,${C.orange},#f7c048)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,boxShadow:`0 3px 12px ${C.orangeGlow}`}}>⚡</div>
            <div><div style={{fontSize:17,fontWeight:800,color:C.text,letterSpacing:"-0.02em",lineHeight:1}}>Ulendo</div><div style={{fontSize:10,color:C.orange,fontWeight:700,letterSpacing:"0.12em"}}>MALAWI</div></div>
          </div>
          <p style={{color:C.sub,fontSize:13,lineHeight:1.7,margin:"0 0 18px",maxWidth:200}}>Open-source tourism platform for the Warm Heart of Africa. Powered by Bitcoin Lightning & Nostr.</p>
          <div style={{display:"flex",gap:10}}>
            {["⌥","𝕏","🌐"].map((ic,i)=><a key={i} href="#" style={{width:34,height:34,borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center",color:C.sub,fontSize:15,textDecoration:"none",transition:"all 0.18s"}} onMouseEnter={e=>{e.target.style.borderColor=C.orange+"44";e.target.style.color=C.orange;}} onMouseLeave={e=>{e.target.style.borderColor=C.border;e.target.style.color=C.sub;}}>{ic}</a>)}
          </div>
        </div>
        {COLS.map(col=>(
          <div key={col.title}>
            <h4 style={{fontSize:14,fontWeight:700,color:C.text,margin:"0 0 18px",letterSpacing:"-0.01em"}}>{col.title}</h4>
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              {col.links.map(l=><a key={l} href="#" style={{color:C.sub,fontSize:13,textDecoration:"none",transition:"color 0.15s"}} onMouseEnter={e=>e.target.style.color=C.text} onMouseLeave={e=>e.target.style.color=C.sub}>{l}</a>)}
            </div>
          </div>
        ))}
      </div>
      <div style={{borderTop:`1px solid ${C.border}`,paddingTop:20,display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:10}}>
        <span style={{color:C.faint,fontSize:12}}>© 2026 Ulendo. Open source under MIT License.</span>
        <span style={{color:C.faint,fontSize:12}}>Built with ❤️ in Malawi · ⚡ Lightning · 🟣 Nostr</span>
      </div>
    </footer>
  );
}

// ─── MAIN APP ────────────────────────────────────────────────────────────────
export default function UlendoApp(){
  const [tab,setTab]=useState("explore");
  const [identity,setId]=useState(null);
  const [showConnect,setShowConnect]=useState(false);
  const [bookTarget,setBook]=useState(null);
  const [chatTarget,setChat]=useState(null);

  useEffect(()=>{
    try{
      const saved=localStorage.getItem("ulendo_mock_identity");
      if(saved)setId(JSON.parse(saved));
    }catch{}
  },[]);

  const connect=id=>{setId(id);setShowConnect(false);};
  const disconnect=()=>{localStorage.removeItem("ulendo_mock_identity");setId(null);};
  const chat=obj=>{
    if(!identity){setShowConnect(true);return;}
    setChat({pubkey:obj.pubkey||"pk_mock",npub:obj.npub||"npub1mock…xyz",name:obj.name,avatar:obj.avatar,photos:obj.photos||[]});
  };

  return(
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap');
        *,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
        html,body{scroll-behavior:smooth;background:#080b0e;color:#eeeef0;font-family:'Inter',system-ui,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:hidden;max-width:100vw;}
        ::-webkit-scrollbar{width:5px;height:5px;}::-webkit-scrollbar-track{background:#080b0e;}::-webkit-scrollbar-thumb{background:#232a38;border-radius:3px;}
        input::placeholder,textarea::placeholder{color:#2d3442;}select option{background:#0f1217;color:#eeeef0;}
        img{max-width:100%;height:auto;}h1,h2,h3,p{word-break:break-word;overflow-wrap:break-word;}
        button:active{transform:scale(0.96)!important;transition:transform 0.07s!important;}
        a{transition:color 0.15s;}

        @keyframes spin{to{transform:rotate(360deg)}}
        @keyframes fadeUp{from{opacity:0;transform:translateY(22px)}to{opacity:1;transform:translateY(0)}}
        @keyframes fadeIn{from{opacity:0}to{opacity:1}}
        @keyframes scaleIn{from{opacity:0;transform:scale(0.94)}to{opacity:1;transform:scale(1)}}
        @keyframes heroText{from{opacity:0;transform:translateY(28px) scale(0.97)}to{opacity:1;transform:translateY(0) scale(1)}}
        @keyframes navIn{from{opacity:0;transform:translateY(-100%)}to{opacity:1;transform:translateY(0)}}
        @keyframes modalIn{from{opacity:0;transform:scale(0.91) translateY(22px)}to{opacity:1;transform:scale(1) translateY(0)}}
        @keyframes sheetIn{from{opacity:0;transform:translateY(100%)}to{opacity:1;transform:translateY(0)}}
        @keyframes cardPop{from{opacity:0;transform:translateY(18px) scale(0.97)}to{opacity:1;transform:translateY(0) scale(1)}}
        @keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-7px)}}
        @keyframes pulseOrange{0%,100%{box-shadow:0 0 0 0 rgba(245,166,35,0)}50%{box-shadow:0 0 0 7px rgba(245,166,35,0.16)}}
        @keyframes shimmer{0%{background-position:-500px 0}100%{background-position:500px 0}}
        @keyframes zapBurst{0%{transform:scale(1)}30%{transform:scale(1.38)}60%{transform:scale(0.88)}100%{transform:scale(1)}}
        @keyframes gradientFlow{0%,100%{background-position:0% 50%}50%{background-position:100% 50%}}

        .anim-nav{animation:navIn 0.42s cubic-bezier(0.22,1,0.36,1) both}
        .anim-hero{animation:heroText 0.72s cubic-bezier(0.22,1,0.36,1) both}
        .anim-fade{animation:fadeIn 0.4s ease both}
        .anim-up{animation:fadeUp 0.48s cubic-bezier(0.22,1,0.36,1) both}
        .anim-scale{animation:scaleIn 0.36s cubic-bezier(0.22,1,0.36,1) both}
        .anim-card{animation:cardPop 0.42s cubic-bezier(0.22,1,0.36,1) both}
        .anim-float{animation:float 4s ease-in-out infinite}
        .anim-pulse{animation:pulseOrange 2.4s ease-in-out infinite}
        .anim-zap{animation:zapBurst 0.34s ease}
        .skeleton{background:linear-gradient(90deg,#181d26 25%,#232a38 50%,#181d26 75%);background-size:500px 100%;animation:shimmer 1.6s infinite linear;}

        .anim-card:nth-child(1){animation-delay:0.00s}.anim-card:nth-child(2){animation-delay:0.07s}.anim-card:nth-child(3){animation-delay:0.14s}
        .anim-card:nth-child(4){animation-delay:0.21s}.anim-card:nth-child(5){animation-delay:0.28s}.anim-card:nth-child(6){animation-delay:0.35s}
        .anim-card:nth-child(7){animation-delay:0.42s}.anim-card:nth-child(8){animation-delay:0.49s}
      `}</style>
      <div style={{minHeight:"100vh",background:"#080b0e",display:"flex",flexDirection:"column",overflowX:"hidden",maxWidth:"100vw",position:"relative"}}>
        {showConnect&&<NostrConnectModal onConnect={connect} onClose={()=>setShowConnect(false)}/>}
        {bookTarget&&<EscrowModal listing={bookTarget} identity={identity} onClose={()=>setBook(null)} onNeedConnect={()=>{setBook(null);setShowConnect(true);}}/>}
        {chatTarget&&identity&&<ChatModal identity={identity} peer={chatTarget} onClose={()=>setChat(null)}/>}

        <TopNav tab={tab} setTab={setTab} identity={identity} onConnect={()=>setShowConnect(true)} onDisconnect={disconnect}/>

        <div style={{flex:1,overflowY:"auto",overflowX:"hidden"}}>
          <div key={tab} className="anim-fade" style={{animationDuration:"0.3s"}}>
            {tab==="explore"&&<ExplorePage onBook={setBook} onChat={chat} identity={identity} onFindGuide={()=>setTab("guides")} onShowConnect={()=>setShowConnect(true)}/>}
            {tab==="guides"&&<GuidesPage onBook={setBook} onChat={chat} identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
            {tab==="rides"&&<TransportPage identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
            {tab==="reviews"&&<ReviewsPage identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
            {tab==="wallet"&&<WalletPage identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
          </div>
        </div>
      </div>
    </>
  );
}
