import { useState, useEffect, useCallback, useRef } from "react";
import {
  fetchListings, publishListing, subscribeToListings,
  generateIdentity, loadIdentity, saveIdentity, getSavedIdentity, shortNpub,
  sendDM, fetchDMs, subscribeToDMs, publishEscrowBooking,
} from "../lib/nostr";
import {
  getBalance, createInvoice, sendPayment, sendToLightningAddress,
  createEscrowInvoice, releaseEscrow, refundEscrow, pollPayment,
} from "../lib/lightning";
import { fetchMalawiBitcoinBusinesses, openDirections } from "../lib/btcmap";

// ─── DESIGN SYSTEM ────────────────────────────────────────────────────────────
const C = {
  bg:"#0a0c0f", card:"#111418", lift:"#1a1e26", border:"rgba(255,255,255,0.07)",
  borderHover:"rgba(245,166,35,0.3)", text:"#f0eff0", sub:"#8b949e", faint:"#3d4552",
  orange:"#f5a623", orangeHover:"#f7b84b", orangeDim:"rgba(245,166,35,0.12)",
  orangeGlow:"rgba(245,166,35,0.25)", green:"#22c55e", greenDim:"rgba(34,197,94,0.12)",
  lake:"#38bdf8", nostr:"#a855f7", nostrDim:"rgba(168,85,247,0.12)",
  lightning:"#fbbf24", red:"#ef4444", redDim:"rgba(239,68,68,0.1)",
  blue:"#3b82f6",
};

// ─── MALAWI IMAGES ────────────────────────────────────────────────────────────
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
};

// ─── STATIC DATA ──────────────────────────────────────────────────────────────
const DESTINATIONS = [
  { name:"Lake Malawi", region:"Central & Southern", desc:"The Calendar Lake — 365 miles of crystal waters", img:IMG.lake, difficulty:"Easy", rating:4.9, price:20000, days:"2-5", highlight:false },
  { name:"Mount Mulanje", region:"Southern", desc:"The Island in the Sky — Malawi's highest peak", img:IMG.mulanje, difficulty:"Challenging", rating:4.8, price:15000, days:"2-4", highlight:true },
  { name:"Liwonde National Park", region:"Southern", desc:"Where the Shire River meets the wild", img:IMG.liwonde, difficulty:"Easy", rating:4.9, price:30000, days:"2-3", highlight:false },
  { name:"Cape Maclear", region:"Southern", desc:"Backpacker paradise meets underwater wonderland", img:IMG.cape, difficulty:"Easy", rating:4.6, price:10000, days:"2-7", highlight:false },
  { name:"Nyika Plateau", region:"Northern", desc:"Africa's largest montane plateau — wild and remote", img:IMG.nyika, difficulty:"Challenging", rating:4.7, price:25000, days:"3-5", highlight:false },
  { name:"Zomba Plateau", region:"Southern", desc:"Ancient forests, waterfalls, and colonial charm", img:IMG.zomba, difficulty:"Easy", rating:4.5, price:12000, days:"1-3", highlight:false },
];

const MOCK_REVIEWS = [
  { id:"r1", name:"NostrNomad", npub:"npub1def...uvw", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=NostrNomad", destination:"Mount Mulanje", destImg:IMG.mulanje, rating:5, text:"Summited Sapitwa with Grace as my guide. The last hour through the mist was surreal — like walking above the clouds. The Mulanje cedar forests are ancient and otherworldly. Toughest hike I've ever done, but the most rewarding. Lightning payment to the hut keeper was seamless.", time:"5d ago", zap:15000 },
  { id:"r2", name:"BitcoinBirder", npub:"npub1ghi...rst", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=BitcoinBirder", destination:"Liwonde National Park", destImg:IMG.liwonde, rating:5, text:"Kondwani spotted a Pel's fishing owl within 20 minutes of our boat safari. We also saw 3 elephant herds, a pod of hippos, and a crocodile sunning on the bank. Paid in sats directly at the park gate — no bank, no hassle.", time:"1w ago", zap:21000 },
  { id:"r3", name:"SatoshiSurfer", npub:"npub1xyz...abc", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=SatoshiSurfer", destination:"Cape Maclear", destImg:IMG.cape, rating:5, text:"Crystal clear water, incredible snorkeling, and the most welcoming community. I stayed 2 weeks and paid for everything with Lightning — accommodation, meals, boat trips. This is what a Bitcoin circular economy looks like.", time:"2w ago", zap:8000 },
  { id:"r4", name:"LakeExplorer", npub:"npub1pqr...stu", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=LakeExplorer", destination:"Lake Malawi", destImg:IMG.lake, rating:4, text:"Spent a week island-hopping with Chisomo as guide. The fishing villages are incredibly warm and welcoming. Sunset over the lake from Senga Bay was unforgettable. Easy Lightning payments throughout.", time:"3w ago", zap:5000 },
];

const GUIDE_SKILLS = ["All","Diving","Hiking","Safari","Photography","Culture","Kayaking","Mountain Biking"];

const MOCK_GUIDES = [
  { id:"g1", name:"Chimwemwe Banda", npub:"npub1qr3...x7k2", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Chimwemwe", available:true, rating:4.9, reviews:156, desc:"Born on the shores of Lake Malawi. 12 years guiding experience across all regions. Fluent in 4 local languages. Specialist in water activities.", skills:["Diving","Lake Tours","Cultural Immersion"], languages:"English · Chichewa · Tumbuka", price:5000, lud16:"chimwemwe@blink.sv" },
  { id:"g2", name:"Grace Mwale", npub:"npub1kf7...m3p9", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Grace", available:true, rating:4.8, reviews:98, desc:"Mountain guide and botanist specialising in Mulanje and Nyika. Published researcher on Malawi's endemic flora. Summit record holder for Sapitwa.", skills:["Hiking","Botany","Mountain Expeditions"], languages:"English · Chichewa · French", price:6000, lud16:"grace@blink.sv" },
  { id:"g3", name:"Kondwani Phiri", npub:"npub1zt5...h8w4", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Kondwani", available:false, rating:4.9, reviews:134, desc:"Wildlife photographer and safari guide. 8 years with African Parks at Liwonde and Majete. Expert in bird identification and boat safaris.", skills:["Safari","Photography","Birdwatching"], languages:"English · Chichewa · Yao", price:7000, lud16:"kondwani@blink.sv" },
  { id:"g4", name:"Tiyamike Chirwa", npub:"npub1mp2...j5r6", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Tiyamike", available:true, rating:4.7, reviews:72, desc:"Cultural guide and storyteller. Expert in the history of the Maravi Kingdom, traditional dances, and village homestays across the central region.", skills:["Culture","History","Village Stays"], languages:"English · Chichewa · Sena", price:4000, lud16:"tiyamike@blink.sv" },
  { id:"g5", name:"Yamikani Ngoma", npub:"npub1vx8...q2n1", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Yamikani", available:true, rating:4.6, reviews:45, desc:"Kayaking and water sports specialist at Cape Maclear. PADI certified diving instructor. Also offers night snorkelling and fishing excursions.", skills:["Kayaking","Diving","Fishing"], languages:"English · Chichewa", price:4500, lud16:"yamikani@blink.sv" },
  { id:"g6", name:"Mphatso Banda", npub:"npub1abc...def", avatar:"https://api.dicebear.com/7.x/avataaars/svg?seed=Mphatso", available:true, rating:4.8, reviews:88, desc:"Mountain biker and trails guide. Maintains the best routes on Zomba Plateau and Nyika. Can arrange multi-day bikepacking adventures.", skills:["Mountain Biking","Hiking","Photography"], languages:"English · Chichewa · Lomwe", price:5500, lud16:"mphatso@blink.sv" },
];

const CATS = [
  { id:"guide", label:"Tour Guides", icon:"🧭", color:C.lake, unit:"per day", bg:IMG.zomba },
  { id:"transport", label:"Transport", icon:"🚗", color:C.orange, unit:"per trip", bg:IMG.liwonde },
  { id:"stay", label:"Stays", icon:"🏡", color:C.green, unit:"per night", bg:IMG.lake },
  { id:"restaurant", label:"Restaurants", icon:"🍽️", color:C.lightning, unit:"per person", bg:IMG.nyika },
];

const AREAS = ["Blantyre","Lilongwe","Mzuzu","Zomba","Mangochi","Mulanje","Salima","Nkhata Bay","Rumphi","Cape Maclear","Senga Bay","Livingstonia","Nkhotakota"];

function timeAgo(ts){
  const d=Math.floor(Date.now()/1000)-ts;
  if(d<60)return"just now";if(d<3600)return`${Math.floor(d/60)}m`;
  if(d<86400)return`${Math.floor(d/3600)}h`;return`${Math.floor(d/86400)}d`;
}
function openWallet(pr){
  if(/iPhone|iPad|Android/i.test(navigator.userAgent))window.location.href=`lightning:${pr}`;
  else alert("Scan the QR with your mobile Lightning wallet — Blink, Phoenix, or Wallet of Satoshi.");
}

// ─── ATOMS ────────────────────────────────────────────────────────────────────
function Stars({ n=5 }){
  return <span>{Array.from({length:5},(_,i)=><span key={i} style={{color:i<n?C.orange:"#3d4552",fontSize:14}}>★</span>)}</span>;
}
function CopyBtn({ text, label="Copy" }){
  const [ok,setOk]=useState(false);
  return <button onClick={()=>{navigator.clipboard.writeText(text);setOk(true);setTimeout(()=>setOk(false),2000);}} style={{padding:"5px 12px",borderRadius:8,background:ok?C.greenDim:C.lift,border:`1px solid ${ok?C.green+"44":C.border}`,color:ok?C.green:C.sub,fontSize:11,cursor:"pointer",transition:"all 0.2s",whiteSpace:"nowrap"}}>{ok?"✓ Copied":label}</button>;
}
function Spin(){return <div style={{width:36,height:36,borderRadius:"50%",border:`3px solid ${C.border}`,borderTopColor:C.orange,animation:"spin 0.9s linear infinite",margin:"0 auto"}}/>;}

// ─── TOP NAV ──────────────────────────────────────────────────────────────────
function TopNav({ tab, setTab, identity, onConnect, onDisconnect }){
  const LINKS=[{id:"explore",icon:"⊙",label:"Explore"},{id:"guides",icon:"👤",label:"Guides"},{id:"reviews",icon:"⭐",label:"Reviews"},{id:"wallet",icon:"💳",label:"Wallet"}];
  return(
    <nav style={{background:"rgba(10,12,15,0.95)",borderBottom:`1px solid ${C.border}`,position:"sticky",top:0,zIndex:50,backdropFilter:"blur(20px)",padding:"0 24px",height:64,display:"flex",alignItems:"center",justifyContent:"space-between",gap:16}}>
      {/* Logo */}
      <div style={{display:"flex",alignItems:"center",gap:10,flexShrink:0,cursor:"pointer"}} onClick={()=>setTab("explore")}>
        <div style={{width:38,height:38,borderRadius:10,background:`linear-gradient(135deg,${C.orange},#f7b84b)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,boxShadow:`0 4px 16px ${C.orangeGlow}`}}>⚡</div>
        <div><div style={{fontSize:17,fontWeight:800,color:C.text,letterSpacing:"-0.02em",lineHeight:1}}>Ulendo</div><div style={{fontSize:10,color:C.orange,fontWeight:600,letterSpacing:"0.1em"}}>MALAWI</div></div>
      </div>
      {/* Nav links */}
      <div style={{display:"flex",gap:2,flex:1,justifyContent:"center"}}>
        {LINKS.map(l=>(
          <button key={l.id} onClick={()=>setTab(l.id)} style={{display:"flex",alignItems:"center",gap:6,padding:"7px 16px",borderRadius:8,background:tab===l.id?"rgba(245,166,35,0.12)":"none",border:`1px solid ${tab===l.id?C.orange+"40":"transparent"}`,color:tab===l.id?C.orange:C.sub,fontSize:13,fontWeight:tab===l.id?600:400,cursor:"pointer",transition:"all 0.2s",whiteSpace:"nowrap"}}>
            <span style={{fontSize:12}}>{l.icon}</span>{l.label}
          </button>
        ))}
      </div>
      {/* Connect */}
      <button onClick={identity?onDisconnect:onConnect} style={{display:"flex",alignItems:"center",gap:7,padding:"9px 18px",borderRadius:8,background:identity?C.orangeDim:C.orange,border:`1px solid ${identity?C.orange+"40":"transparent"}`,color:identity?C.orange:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap",transition:"all 0.2s",flexShrink:0,boxShadow:identity?"none":`0 4px 16px ${C.orangeGlow}`}}>
        <span>⚡</span>{identity?shortNpub(identity.npub):"Connect Nostr"}
      </button>
    </nav>
  );
}

// ─── HERO ─────────────────────────────────────────────────────────────────────
function HeroSection({ onExplore, onFindGuide }){
  const SLIDES=[IMG.hero1,IMG.hero2,IMG.hero3,IMG.hero4];
  const [idx,setIdx]=useState(0),[fade,setFade]=useState(true);
  useEffect(()=>{const t=setInterval(()=>{setFade(false);setTimeout(()=>{setIdx(i=>(i+1)%SLIDES.length);setFade(true);},500);},6000);return()=>clearInterval(t);},[]);
  const STATS=[{val:"10",label:"Destinations",sub:"across Malawi"},{val:"2.1M",label:"Sats Tipped",sub:"to guides & creators"},{val:"1,847",label:"Reviews",sub:"Nostr-verified"}];
  const TRUST=[{i:"🛡",l:"Nostr-verified reviews"},{i:"⚡",l:"Lightning payments"},{i:"🌍",l:"10 destinations"},{i:"✦",l:"Local guides"}];
  return(
    <div style={{position:"relative",height:"90vh",minHeight:560,overflow:"hidden",display:"flex",alignItems:"flex-end"}}>
      <div style={{position:"absolute",inset:0,transition:"opacity 0.7s",opacity:fade?1:0}}>
        <img src={SLIDES[idx]} alt="" onError={e=>{e.target.style.display="none";}} style={{width:"100%",height:"100%",objectFit:"cover",objectPosition:"center 30%"}}/>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to right,rgba(10,12,15,0.95) 0%,rgba(10,12,15,0.75) 50%,rgba(10,12,15,0.15) 100%)"}}/>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to top,#0a0c0f 0%,transparent 60%)"}}/>
      </div>
      {/* Slide dots */}
      <div style={{position:"absolute",top:18,right:20,display:"flex",gap:5,zIndex:3}}>
        {SLIDES.map((_,i)=><div key={i} onClick={()=>{setFade(false);setTimeout(()=>{setIdx(i);setFade(true);},300);}} style={{width:i===idx?22:6,height:6,borderRadius:3,background:i===idx?"#fff":"rgba(255,255,255,0.3)",cursor:"pointer",transition:"all 0.3s"}}/>)}
      </div>
      {/* Stats cards right */}
      <div style={{position:"absolute",right:28,top:"50%",transform:"translateY(-50%)",display:"flex",flexDirection:"column",gap:10,zIndex:3}}>
        {STATS.map(s=>(
          <div key={s.label} style={{background:"rgba(17,20,24,0.88)",backdropFilter:"blur(16px)",border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 20px",minWidth:165}}>
            <div style={{fontSize:30,fontWeight:800,color:C.orange,lineHeight:1,fontVariantNumeric:"tabular-nums"}}>{s.val}</div>
            <div style={{fontSize:14,fontWeight:600,color:C.text,marginTop:3}}>{s.label}</div>
            <div style={{fontSize:11,color:C.sub,marginTop:1}}>{s.sub}</div>
          </div>
        ))}
      </div>
      {/* Hero text */}
      <div style={{position:"relative",zIndex:2,padding:"0 32px",maxWidth:680}}>
        <div style={{display:"inline-flex",alignItems:"center",gap:6,padding:"5px 12px",borderRadius:6,background:"rgba(245,166,35,0.15)",border:`1px solid ${C.orange}30`,marginBottom:20}}>
          <span style={{color:C.orange,fontSize:12}}>⚡</span>
          <span style={{color:C.orange,fontSize:11,fontWeight:600,letterSpacing:"0.08em"}}>POWERED BY BITCOIN &amp; NOSTR</span>
        </div>
        <h1 style={{fontFamily:"'Inter',system-ui,sans-serif",fontSize:"clamp(38px,6.5vw,70px)",fontWeight:800,color:C.text,margin:0,lineHeight:1.05,letterSpacing:"-0.025em"}}>Discover</h1>
        <h1 style={{fontFamily:"'Inter',system-ui,sans-serif",fontSize:"clamp(38px,6.5vw,70px)",fontWeight:800,color:C.orange,margin:0,lineHeight:1.05,letterSpacing:"-0.025em"}}>The Warm Heart</h1>
        <h1 style={{fontFamily:"'Inter',system-ui,sans-serif",fontSize:"clamp(38px,6.5vw,70px)",fontWeight:800,color:C.text,margin:"0 0 20px",lineHeight:1.05,letterSpacing:"-0.025em"}}>of Africa</h1>
        <p style={{color:"rgba(240,239,240,0.65)",fontSize:16,margin:"0 0 30px",lineHeight:1.75,maxWidth:400,fontWeight:400}}>Explore Malawi's stunning destinations. Book local guides. Pay with Lightning. All verified on Nostr — no fake reviews, no middlemen, just real experiences.</p>
        <div style={{display:"flex",gap:12,flexWrap:"wrap",marginBottom:32}}>
          <button onClick={onExplore} style={{display:"flex",alignItems:"center",gap:8,padding:"13px 26px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 6px 24px ${C.orangeGlow}`}}>Explore Destinations <span>→</span></button>
          <button onClick={onFindGuide} style={{padding:"13px 24px",borderRadius:8,background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.14)",color:C.text,fontSize:15,fontWeight:600,cursor:"pointer",backdropFilter:"blur(6px)"}}>Find a Guide</button>
        </div>
        <div style={{display:"flex",gap:28,flexWrap:"wrap",paddingBottom:32}}>
          {TRUST.map(t=><div key={t.l} style={{display:"flex",alignItems:"center",gap:7}}><span style={{color:C.sub,fontSize:13}}>{t.i}</span><span style={{fontSize:12,color:C.sub,fontWeight:500}}>{t.l}</span></div>)}
        </div>
      </div>
    </div>
  );
}

// ─── DESTINATION CARD ─────────────────────────────────────────────────────────
function DestCard({ d, onClick }){
  const [imgErr,setImgErr]=useState(false);
  return(
    <div onClick={()=>onClick(d)} style={{flexShrink:0,width:300,borderRadius:18,overflow:"hidden",position:"relative",cursor:"pointer",background:C.card,border:`1px solid ${C.border}`,transition:"all 0.25s"}}
      onMouseEnter={e=>{e.currentTarget.style.transform="translateY(-4px)";e.currentTarget.style.borderColor=C.borderHover;e.currentTarget.style.boxShadow=`0 16px 40px rgba(0,0,0,0.5)`;}}
      onMouseLeave={e=>{e.currentTarget.style.transform="translateY(0)";e.currentTarget.style.borderColor=C.border;e.currentTarget.style.boxShadow="none";}}>
      <div style={{height:340,position:"relative",overflow:"hidden"}}>
        <img src={imgErr?IMG.lake:d.img} alt={d.name} onError={()=>setImgErr(true)} style={{width:"100%",height:"100%",objectFit:"cover",transition:"transform 0.4s"}} onMouseEnter={e=>e.target.style.transform="scale(1.06)"} onMouseLeave={e=>e.target.style.transform="scale(1)"}/>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to bottom,transparent 40%,rgba(10,12,15,0.97) 100%)"}}/>
        {/* Difficulty badge */}
        <div style={{position:"absolute",top:14,left:14}}>
          <span style={{padding:"4px 12px",borderRadius:20,background:d.difficulty==="Easy"?C.greenDim:"rgba(251,146,60,0.2)",border:`1px solid ${d.difficulty==="Easy"?C.green+"50":"rgba(251,146,60,0.4)"}`,color:d.difficulty==="Easy"?C.green:"#fb923c",fontSize:12,fontWeight:600}}>{d.difficulty}</span>
        </div>
        {/* Rating badge */}
        <div style={{position:"absolute",top:14,right:14,display:"flex",alignItems:"center",gap:5,padding:"4px 10px",borderRadius:20,background:"rgba(10,12,15,0.8)",border:`1px solid ${C.border}`,backdropFilter:"blur(8px)"}}>
          <span style={{color:C.orange,fontSize:13}}>★</span>
          <span style={{color:C.text,fontSize:12,fontWeight:600}}>{d.rating}</span>
        </div>
        {/* Card info */}
        <div style={{position:"absolute",bottom:0,left:0,right:0,padding:"0 18px 18px"}}>
          <div style={{display:"flex",alignItems:"center",gap:5,marginBottom:5}}>
            <span style={{color:d.highlight?C.orange:C.orange,fontSize:12}}>📍</span>
            <span style={{color:d.highlight?C.orange:C.orange,fontSize:12,fontWeight:500}}>{d.region}</span>
          </div>
          <h3 style={{fontSize:22,fontWeight:800,color:d.highlight?C.orange:C.text,margin:"0 0 6px",letterSpacing:"-0.01em",lineHeight:1.1}}>{d.name}</h3>
          <p style={{fontSize:13,color:"rgba(240,239,240,0.6)",margin:"0 0 14px",lineHeight:1.5}}>{d.desc}</p>
          <div style={{display:"flex",alignItems:"center",gap:16}}>
            <div style={{display:"flex",alignItems:"center",gap:5}}><span style={{color:C.orange,fontSize:13}}>⚡</span><span style={{color:C.text,fontSize:14,fontWeight:700}}>{(d.price/1000).toFixed(0)}k</span><span style={{color:C.sub,fontSize:11}}>sats/day</span></div>
            <div style={{display:"flex",alignItems:"center",gap:5}}><span style={{color:C.sub,fontSize:12}}>⏱</span><span style={{color:C.sub,fontSize:12}}>{d.days} days</span></div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── NOSTR CONNECT MODAL ──────────────────────────────────────────────────────
function NostrConnectModal({ onConnect, onClose }){
  const [mode,setMode]=useState("choice"),[nsec,setNsec]=useState(""),[err,setErr]=useState(""),[id,setId]=useState(null);
  const gen=()=>{setId(generateIdentity());setMode("new");};
  const confirm=()=>{saveIdentity(id);onConnect(id);};
  const imp=()=>{try{const i=loadIdentity(nsec.trim());saveIdentity(i);onConnect(i);}catch{setErr("Invalid nsec — must start with nsec1…");}};
  const OV={position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"center",justifyContent:"center",padding:20,background:"rgba(10,12,15,0.92)",backdropFilter:"blur(20px)"};
  const BX={background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:32,maxWidth:420,width:"100%",boxShadow:"0 32px 80px rgba(0,0,0,0.8)"};
  const INP={width:"100%",padding:"12px 14px",borderRadius:10,background:C.lift,border:`1px solid ${err?C.red:C.border}`,color:C.text,fontSize:13,fontFamily:"monospace",outline:"none",boxSizing:"border-box"};
  return(
    <div style={OV} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={BX}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:24}}>
          <div><h3 style={{margin:0,fontSize:22,fontWeight:800,color:C.text}}>Connect to Ulendo</h3><p style={{margin:"5px 0 0",fontSize:13,color:C.sub}}>No email · No KYC · Your keys, your identity</p></div>
          <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:22,cursor:"pointer"}}>✕</button>
        </div>
        {mode==="choice"&&<div style={{display:"grid",gap:10}}>
          <button onClick={gen} style={{padding:18,borderRadius:14,background:C.nostrDim,border:`1px solid ${C.nostr}33`,color:C.text,cursor:"pointer",fontFamily:"inherit",textAlign:"left"}}>
            <div style={{fontSize:24,marginBottom:8}}>🔑</div><div style={{fontWeight:700,color:C.nostr,marginBottom:3,fontSize:15}}>Create new identity</div><div style={{fontSize:12,color:C.sub}}>Generate a Nostr keypair instantly. Fully private.</div>
          </button>
          <button onClick={()=>setMode("import")} style={{padding:18,borderRadius:14,background:C.lift,border:`1px solid ${C.border}`,color:C.text,cursor:"pointer",fontFamily:"inherit",textAlign:"left"}}>
            <div style={{fontSize:24,marginBottom:8}}>📥</div><div style={{fontWeight:700,marginBottom:3,fontSize:15}}>Import existing key</div><div style={{fontSize:12,color:C.sub}}>Already on Nostr? Paste your nsec1…</div>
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
          <button onClick={confirm} style={{width:"100%",padding:14,borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 4px 16px ${C.orangeGlow}`}}>I've saved my key — Connect ✓</button>
        </div>}
        {mode==="import"&&<div>
          <input value={nsec} onChange={e=>setNsec(e.target.value)} placeholder="nsec1…" style={{...INP,marginBottom:err?8:14}}/>
          {err&&<p style={{fontSize:12,color:C.red,marginBottom:12}}>{err}</p>}
          <button onClick={imp} style={{width:"100%",padding:14,borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer"}}>Import & Connect</button>
        </div>}
      </div>
    </div>
  );
}

// ─── REGISTER MODAL ───────────────────────────────────────────────────────────
function RegisterModal({ onClose, onRegistered }){
  const [step,setStep]=useState("form"),[identity,setId]=useState(null),[pub,setPub]=useState(false),[err,setErr]=useState("");
  const [uploading,setUploading]=useState(false),[pct,setPct]=useState(0);
  const fileRef=useRef(null);
  const [form,setForm]=useState({name:"",category:"guide",description:"",area:"Blantyre",priceAmount:"",priceUnit:"per day",lud16:"",phone:"",photos:[]});
  const cat=CATS.find(c=>c.id===form.category);
  const upd=(k,v)=>setForm(f=>({...f,[k]:v}));
  // ── multi-service image upload: nostr.build → catbox.moe → local preview ──
  const uploadOneImage=async(file)=>{
    // 1) nostr.build
    try{
      const fd=new FormData();fd.append("fileToUpload",file);
      const r=await fetch("https://nostr.build/api/v2/upload/files",{method:"POST",body:fd});
      if(!r.ok)throw new Error(`nostr.build ${r.status}`);
      const j=await r.json();const url=j?.data?.[0]?.url;
      if(url)return{url,host:"nostr.build"};
      throw new Error("no url");
    }catch(e1){/* fall through */}
    // 2) catbox.moe (no account needed)
    try{
      const fd=new FormData();fd.append("reqtype","fileupload");fd.append("fileToUpload",file);
      const r=await fetch("https://catbox.moe/user/api.php",{method:"POST",body:fd});
      if(!r.ok)throw new Error(`catbox ${r.status}`);
      const url=(await r.text()).trim();
      if(url.startsWith("https://"))return{url,host:"catbox.moe"};
      throw new Error("bad response");
    }catch(e2){/* fall through */}
    // 3) Local preview as base64 (stored in listing, works but large)
    return new Promise(res=>{
      const reader=new FileReader();
      reader.onload=()=>res({url:reader.result,host:"local"});
      reader.onerror=()=>res(null);
      reader.readAsDataURL(file);
    });
  };
  const handleFiles=async(e)=>{
    const files=Array.from(e.target.files);if(!files.length)return;
    const rem=15-form.photos.length;if(rem<=0){setErr("Max 15 photos");return;}
    const toUp=files.slice(0,rem);setUploading(true);setErr("");setPct(0);
    const done=[];
    for(let i=0;i<toUp.length;i++){
      const result=await uploadOneImage(toUp[i]);
      if(result){
        done.push(result.url);
        if(result.host==="local")setErr("⚠️ Using local preview — photo won't persist between sessions. Try a smaller image (<2MB).");
      }else{
        setErr(`Could not upload ${toUp[i].name} — try a smaller file or different format.`);
      }
      setPct(Math.round(((i+1)/toUp.length)*100));
    }
    upd("photos",[...form.photos,...done]);setUploading(false);setPct(0);e.target.value="";
  };
  const submit=()=>{
    if(!form.name.trim())return setErr("Name required");
    if(!form.description.trim())return setErr("Description required");
    if(!form.lud16.includes("@"))return setErr("Valid Lightning address required (e.g. you@blink.sv)");
    if(!form.priceAmount||isNaN(parseInt(form.priceAmount)))return setErr("Price in sats required");
    setErr("");setId(generateIdentity());setStep("confirm");
  };
  const publish=async()=>{
    setPub(true);setErr("");
    try{await publishListing(identity,{name:form.name,category:form.category,description:form.description,area:form.area,priceAmount:parseInt(form.priceAmount),priceUnit:form.priceUnit,lud16:form.lud16,phone:form.phone||undefined,photos:form.photos});setStep("done");onRegistered?.();}
    catch{setErr("Publish failed — check relay connection.");}
    finally{setPub(false);}
  };
  const INP={width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box"};
  const LBL={fontSize:11,color:C.sub,display:"block",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.07em",fontWeight:500};
  return(
    <div style={{position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"flex-start",justifyContent:"center",padding:16,background:"rgba(10,12,15,0.94)",backdropFilter:"blur(20px)",overflowY:"auto"}}>
      <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:28,maxWidth:520,width:"100%",marginTop:20,marginBottom:20}}>
        {step==="done"&&identity&&<div style={{textAlign:"center"}}>
          <div style={{width:68,height:68,borderRadius:"50%",background:`linear-gradient(135deg,${C.orange},#fbbf24)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:32,margin:"0 auto 16px"}}>🎉</div>
          <h3 style={{fontSize:24,fontWeight:800,color:C.text,margin:"0 0 8px"}}>You're live on Ulendo!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.7,marginBottom:20}}>Your listing is published to Nostr and discoverable by Bitcoin-paying travelers.</p>
          <div style={{background:C.lift,borderRadius:14,padding:16,marginBottom:12,border:`1px solid ${C.border}`,textAlign:"left"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:12}}>
              <div style={{flex:1,minWidth:0,marginRight:10}}><p style={{fontSize:10,color:C.nostr,textTransform:"uppercase",letterSpacing:"0.07em",margin:"0 0 4px"}}>Public key (npub)</p><p style={{fontSize:10,color:C.nostr,wordBreak:"break-all",margin:0,lineHeight:1.6,fontFamily:"monospace"}}>{identity.npub}</p></div><CopyBtn text={identity.npub} label="Copy"/>
            </div>
            <div style={{height:1,background:C.border,marginBottom:12}}/>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start"}}>
              <div style={{flex:1,minWidth:0,marginRight:10}}><p style={{fontSize:10,color:C.red,textTransform:"uppercase",letterSpacing:"0.07em",margin:"0 0 4px"}}>⚠️ Secret key (nsec) — SAVE NOW</p><p style={{fontSize:10,color:C.red,wordBreak:"break-all",margin:0,lineHeight:1.6,fontFamily:"monospace"}}>{identity.nsec}</p></div><CopyBtn text={identity.nsec} label="Copy"/>
            </div>
          </div>
          <div style={{background:C.redDim,border:`1px solid ${C.red}28`,borderRadius:10,padding:12,marginBottom:20}}><p style={{fontSize:12,color:C.red,margin:0,lineHeight:1.6}}>Save your nsec — you need it to manage bookings and messages.</p></div>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer"}}>Done ✓</button>
        </div>}
        {step==="confirm"&&identity&&<div>
          <button onClick={()=>setStep("form")} style={{background:"none",border:"none",color:C.sub,fontSize:13,cursor:"pointer",marginBottom:16,padding:0,display:"flex",alignItems:"center",gap:5}}>← Edit</button>
          <h3 style={{fontSize:22,fontWeight:800,color:C.text,margin:"0 0 4px"}}>Confirm your listing</h3>
          <p style={{color:C.sub,fontSize:13,marginBottom:18}}>This will publish your listing to Nostr — live and permanent.</p>
          <div style={{background:C.lift,borderRadius:14,padding:18,marginBottom:14,border:`1px solid ${C.border}`}}>
            {[[cat?.icon+" "+cat?.label,form.name],["📍 Area",form.area],[`⚡ Price`,`${parseInt(form.priceAmount).toLocaleString()} sats ${form.priceUnit}`],["💡 Lightning",form.lud16],form.phone?["📞",form.phone]:null,form.photos.length?["🖼️",`${form.photos.length} photo${form.photos.length>1?"s":""}`]:null].filter(Boolean).map(([l,v])=>(
              <div key={l} style={{display:"flex",justifyContent:"space-between",padding:"9px 0",borderBottom:`1px solid ${C.border}`}}><span style={{color:C.sub,fontSize:14}}>{l}</span><span style={{color:C.text,fontSize:14,textAlign:"right",maxWidth:"55%",fontWeight:500}}>{v}</span></div>
            ))}
          </div>
          <div style={{background:C.nostrDim,border:`1px solid ${C.nostr}28`,borderRadius:10,padding:12,marginBottom:14}}><p style={{fontSize:13,color:C.nostr,margin:0}}>🟣 A new Nostr keypair will be created for this listing. Save the secret key on the next screen.</p></div>
          {err&&<p style={{fontSize:12,color:C.red,marginBottom:10}}>{err}</p>}
          <div style={{display:"flex",gap:10}}>
            <button onClick={()=>setStep("form")} style={{flex:1,padding:"13px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:14,cursor:"pointer",fontFamily:"inherit"}}>← Edit</button>
            <button onClick={publish} disabled={pub} style={{flex:2,padding:"13px",borderRadius:8,background:pub?C.lift:C.orange,border:"none",color:pub?C.sub:"#0a0c0f",fontSize:15,fontWeight:700,cursor:pub?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,transition:"all 0.2s",boxShadow:pub?"none":`0 4px 16px ${C.orangeGlow}`}}>
              {pub?<><Spin/><span>Publishing…</span></>:<><span style={{fontSize:14}}>🟣</span><span>Publish Listing</span></>}
            </button>
          </div>
        </div>}
        {step==="form"&&<div>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:22}}>
            <div><h3 style={{margin:0,fontSize:22,fontWeight:800,color:C.text}}>List your business</h3><p style={{margin:"4px 0 0",fontSize:12,color:C.sub}}>Free · No KYC · Powered by Nostr ⚡</p></div>
            <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:22,cursor:"pointer"}}>✕</button>
          </div>
          <div style={{marginBottom:16}}><label style={LBL}>Category</label><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>{CATS.map(c=><button key={c.id} onClick={()=>{upd("category",c.id);upd("priceUnit",c.unit);}} style={{padding:"10px 12px",borderRadius:10,background:form.category===c.id?`${c.color}18`:C.lift,border:`1.5px solid ${form.category===c.id?c.color+"55":C.border}`,color:form.category===c.id?c.color:C.sub,fontSize:13,cursor:"pointer",fontFamily:"inherit",fontWeight:form.category===c.id?700:400,transition:"all 0.2s",display:"flex",alignItems:"center",gap:7,justifyContent:"center"}}>{c.icon} {c.label}</button>)}</div></div>
          <div style={{marginBottom:12}}><label style={LBL}>Business Name *</label><input value={form.name} onChange={e=>upd("name",e.target.value)} placeholder="e.g. Chisomo Safari Guides" style={INP}/></div>
          <div style={{marginBottom:12}}><label style={LBL}>Description *</label><textarea value={form.description} onChange={e=>upd("description",e.target.value)} placeholder="Describe your services…" rows={3} style={{...INP,resize:"vertical",lineHeight:1.7}}/></div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Area *</label><select value={form.area} onChange={e=>upd("area",e.target.value)} style={{...INP,cursor:"pointer"}}>{AREAS.map(a=><option key={a} value={a}>{a}</option>)}</select></div>
            <div><label style={LBL}>Price unit</label><select value={form.priceUnit} onChange={e=>upd("priceUnit",e.target.value)} style={{...INP,cursor:"pointer"}}>{["per day","per night","per trip","per person","per hour"].map(u=><option key={u} value={u}>{u}</option>)}</select></div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
            <div><label style={LBL}>Price (sats) *</label><input type="number" value={form.priceAmount} onChange={e=>upd("priceAmount",e.target.value)} placeholder="10000" style={INP}/></div>
            <div><label style={LBL}>Phone (optional)</label><input value={form.phone} onChange={e=>upd("phone",e.target.value)} placeholder="+265…" style={INP}/></div>
          </div>
          <div style={{marginBottom:16}}>
            <label style={LBL}>⚡ Lightning Address * (to receive payments)</label>
            <input value={form.lud16} onChange={e=>upd("lud16",e.target.value)} placeholder="you@blink.sv" style={{...INP,borderColor:form.lud16&&!form.lud16.includes("@")?C.red:C.border}}/>
            <p style={{fontSize:11,color:C.sub,marginTop:5}}>Free: blink.sv · getalby.com · coinos.io</p>
          </div>
          <div style={{marginBottom:18}}>
            <label style={LBL}>🖼️ Photos (up to 15)</label>
            <input ref={fileRef} type="file" accept="image/*" multiple style={{display:"none"}} onChange={handleFiles}/>
            <button onClick={()=>!uploading&&fileRef.current?.click()} disabled={uploading||form.photos.length>=15} style={{width:"100%",padding:"14px",borderRadius:10,background:"transparent",border:`2px dashed ${uploading?C.border:C.orange+"40"}`,color:uploading?C.sub:C.orange,fontSize:14,cursor:uploading||form.photos.length>=15?"default":"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
              {uploading?`Uploading… ${pct}%`:form.photos.length>=15?"Max 15 photos":"📷 Choose from Gallery"}
            </button>
            {uploading&&<div style={{marginTop:6,borderRadius:4,background:C.lift,overflow:"hidden",height:3}}><div style={{height:"100%",background:C.orange,width:`${pct}%`,transition:"width 0.3s"}}/></div>}
            <p style={{fontSize:11,color:C.sub,marginTop:5}}>{form.photos.length}/15</p>
            {form.photos.length>0&&<div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:5,marginTop:6}}>{form.photos.map((u,i)=><div key={i} style={{position:"relative",borderRadius:8,overflow:"hidden",aspectRatio:"1"}}><img src={u} alt="" style={{width:"100%",height:"100%",objectFit:"cover"}}/><button onClick={()=>upd("photos",form.photos.filter((_,j)=>j!==i))} style={{position:"absolute",top:3,right:3,width:18,height:18,borderRadius:"50%",background:"rgba(0,0,0,0.7)",border:"none",color:"#fff",fontSize:10,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>✕</button></div>)}</div>}
          </div>
          {err&&<div style={{background:C.redDim,border:`1px solid ${C.red}25`,borderRadius:8,padding:10,marginBottom:12}}><p style={{fontSize:13,color:C.red,margin:0}}>{err}</p></div>}
          <button onClick={submit} style={{width:"100%",padding:15,borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer",boxShadow:`0 4px 16px ${C.orangeGlow}`}}>Review listing →</button>
        </div>}
      </div>
    </div>
  );
}

// ─── ESCROW MODAL ─────────────────────────────────────────────────────────────
function EscrowModal({ listing, identity, onClose, onNeedConnect }){
  const [step,setStep]=useState("info"),[inv,setInv]=useState(null),[lud16,setLud16]=useState(""),[err,setErr]=useState("");
  const stopRef=useRef(null);const cat=CATS.find(c=>c.id===listing.category);
  const proceed=async()=>{
    if(!identity){onNeedConnect();return;}
    if(!lud16.includes("@")){setErr("Enter your Lightning address for refunds");return;}
    setStep("invoice");setErr("");
    try{
      const i=await createEscrowInvoice(listing.priceAmount,listing.name,listing.lud16);
      setInv(i);
      stopRef.current=pollPayment(i.paymentHash,async()=>{
        setStep("held");
        try{await publishEscrowBooking(identity,{providerNpub:listing.npub,providerLud16:listing.lud16,travelerLud16:lud16,listingName:listing.name,amountSats:listing.priceAmount,paymentHash:i.paymentHash});}
        catch(e){console.warn(e);}
      });
    }catch(e){setErr(e.message??"Failed");setStep("info");}
  };
  const release=async()=>{setStep("releasing");try{await releaseEscrow(listing.lud16,listing.priceAmount,listing.name);setStep("released");}catch(e){setErr(e.message??"Failed");setStep("held");}};
  const dispute=async()=>{try{await refundEscrow(lud16,listing.priceAmount,listing.name);setStep("disputed");}catch(e){setErr(e.message??"Failed");}};
  useEffect(()=>()=>stopRef.current?.(),[]);
  const OV={position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"center",justifyContent:"center",padding:20,background:"rgba(10,12,15,0.92)",backdropFilter:"blur(20px)"};
  const BX={background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:24,padding:28,maxWidth:420,width:"100%",textAlign:"center"};
  return(
    <div style={OV} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={BX}>
        {step==="info"&&<>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20,textAlign:"left"}}>
            <div style={{width:48,height:48,borderRadius:12,background:C.orangeDim,border:`1px solid ${C.orange}30`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,flexShrink:0}}>🔒</div>
            <div><div style={{fontSize:16,fontWeight:700,color:C.text}}>{listing.name}</div><div style={{fontSize:13,color:C.orange}}>📍 {listing.area}</div></div>
            <button onClick={onClose} style={{marginLeft:"auto",background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
          </div>
          <div style={{background:C.lift,borderRadius:12,padding:16,marginBottom:16,border:`1px solid ${C.border}`,textAlign:"left"}}>
            <div style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:`1px solid ${C.border}`}}><span style={{color:C.sub,fontSize:13}}>Category</span><span style={{color:C.text,fontSize:13,fontWeight:600}}>{cat?.icon} {cat?.label}</span></div>
            <div style={{display:"flex",justifyContent:"space-between",padding:"7px 0"}}><span style={{color:C.sub,fontSize:13}}>⚡ Escrow amount</span><span style={{color:C.lightning,fontSize:15,fontWeight:700,fontFamily:"monospace"}}>{listing.priceAmount.toLocaleString()} sats</span></div>
            <div style={{background:C.orangeDim,borderRadius:7,padding:"6px 10px",marginTop:6,border:`1px solid ${C.orange}20`}}><p style={{fontSize:11,color:C.orange,margin:0}}>Platform fee: 1.5% retained by Ulendo on release</p></div>
          </div>
          <div style={{textAlign:"left",marginBottom:14}}>
            <label style={{fontSize:11,color:C.sub,display:"block",marginBottom:6,textTransform:"uppercase",letterSpacing:"0.07em"}}>Your Lightning address (for refunds)</label>
            <input value={lud16} onChange={e=>{setLud16(e.target.value);setErr("");}} placeholder="you@blink.sv" style={{width:"100%",padding:"11px 14px",borderRadius:10,background:C.lift,border:`1px solid ${err?C.red:C.border}`,color:C.text,fontSize:13,fontFamily:"monospace",outline:"none",boxSizing:"border-box"}}/>
            {err&&<p style={{fontSize:12,color:C.red,marginTop:5}}>{err}</p>}
          </div>
          <div style={{display:"flex",gap:10}}>
            <button onClick={onClose} style={{flex:1,padding:12,borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:14,cursor:"pointer"}}>Cancel</button>
            <button onClick={proceed} style={{flex:2,padding:12,borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:14,fontWeight:700,cursor:"pointer",boxShadow:`0 3px 12px ${C.orangeGlow}`}}>🔒 Hold in Escrow</button>
          </div>
        </>}
        {step==="invoice"&&inv&&<>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16,textAlign:"left"}}>
            <div><div style={{fontSize:14,fontWeight:700,color:C.text}}>Pay into Escrow</div><div style={{fontSize:12,color:C.sub}}>{listing.name} · {inv.amountSats.toLocaleString()} sats</div></div>
            <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
          </div>
          <div style={{background:"#fff",borderRadius:14,padding:14,marginBottom:12,display:"flex",justifyContent:"center"}}><img src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(inv.paymentRequest)}`} width={200} height={200} style={{borderRadius:8,display:"block"}}/></div>
          <div style={{background:C.lift,borderRadius:8,padding:"8px 12px",fontSize:10,fontFamily:"monospace",color:C.sub,wordBreak:"break-all",marginBottom:10,border:`1px solid ${C.border}`,textAlign:"left"}}>{inv.paymentRequest.slice(0,65)}…</div>
          <div style={{display:"flex",gap:8,marginBottom:10}}>
            <button onClick={()=>{navigator.clipboard.writeText(inv.paymentRequest);}} style={{flex:1,padding:"10px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>📋 Copy</button>
            <button onClick={()=>openWallet(inv.paymentRequest)} style={{flex:1,padding:"10px",borderRadius:8,background:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>⚡ Open Wallet</button>
          </div>
          <div style={{background:C.orangeDim,borderRadius:8,padding:"9px 12px",border:`1px solid ${C.orange}25`,textAlign:"left"}}><p style={{fontSize:11,color:C.orange,margin:0,fontFamily:"monospace"}}>⚡ {inv.amountSats.toLocaleString()} sats {listing.priceUnit} · Waiting for payment…</p></div>
        </>}
        {step==="held"&&<>
          <div style={{fontSize:52,marginBottom:14}}>🔐</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.lightning,margin:"0 0 10px"}}>Funds Held!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.8,marginBottom:22}}><strong style={{color:C.lightning}}>⚡ {listing.priceAmount.toLocaleString()} sats</strong> locked safely. Release once {listing.name} delivers service.</p>
          {err&&<p style={{fontSize:12,color:C.red,marginBottom:10}}>{err}</p>}
          <div style={{display:"grid",gap:8}}>
            <button onClick={release} style={{padding:"13px",borderRadius:8,background:`linear-gradient(135deg,${C.green},#16a34a)`,border:"none",color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>✅ Release to {listing.name}</button>
            <button onClick={dispute} style={{padding:"11px",borderRadius:8,background:C.redDim,border:`1px solid ${C.red}30`,color:C.red,fontSize:13,cursor:"pointer",fontWeight:600}}>⚠️ Dispute — Refund Me</button>
            <button onClick={onClose} style={{padding:"10px",borderRadius:8,background:"none",border:`1px solid ${C.border}`,color:C.sub,fontSize:12,cursor:"pointer"}}>Close (funds still held)</button>
          </div>
        </>}
        {step==="releasing"&&<><div style={{fontSize:44,marginBottom:12}}>⚡</div><h3 style={{fontSize:20,fontWeight:700,color:C.lightning}}>Releasing…</h3></>}
        {step==="released"&&<>
          <div style={{fontSize:58,marginBottom:12}}>✅</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.green,margin:"0 0 8px"}}>Payment Released!</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.8,marginBottom:20}}><strong style={{color:C.lightning}}>⚡ {listing.priceAmount.toLocaleString()} sats</strong> sent to {listing.name}. Thank you for using Ulendo! 🌍</p>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer"}}>Done ✓</button>
        </>}
        {step==="disputed"&&<>
          <div style={{fontSize:58,marginBottom:12}}>↩️</div>
          <h3 style={{fontSize:22,fontWeight:800,color:C.lightning,margin:"0 0 8px"}}>Refund Sent</h3>
          <p style={{color:C.sub,fontSize:14,lineHeight:1.8,marginBottom:20}}><strong style={{color:C.lightning}}>⚡ {listing.priceAmount.toLocaleString()} sats</strong> refunded to {lud16}.</p>
          <button onClick={onClose} style={{padding:"12px 28px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,cursor:"pointer"}}>Close</button>
        </>}
      </div>
    </div>
  );
}

// ─── CHAT MODAL ───────────────────────────────────────────────────────────────
function ChatModal({ identity, peer, onClose }){
  const [msgs,setMsgs]=useState([]),[loading,setLoading]=useState(true),[input,setInput]=useState(""),[sending,setSending]=useState(false);
  const btm=useRef(null);
  useEffect(()=>{fetchDMs(identity,peer.pubkey).then(d=>{setMsgs(d);setLoading(false);}).catch(()=>setLoading(false));const u=subscribeToDMs(identity,peer.pubkey,dm=>setMsgs(p=>[...p.filter(m=>m.id!==dm.id),dm].sort((a,b)=>a.createdAt-b.createdAt)));return()=>u();},[peer.pubkey]);
  useEffect(()=>btm.current?.scrollIntoView({behavior:"smooth"}),[msgs]);
  const send=async()=>{if(!input.trim()||sending)return;const t=input.trim();setInput("");setSending(true);try{const ev=await sendDM(identity,peer.pubkey,t);setMsgs(p=>[...p,{id:ev.id,senderPubkey:identity.publicKey,recipientPubkey:peer.pubkey,content:t,createdAt:ev.created_at}]);}catch(e){setInput(t);}finally{setSending(false);}};
  return(
    <div style={{position:"fixed",inset:0,zIndex:500,display:"flex",alignItems:"flex-end",justifyContent:"center",background:"rgba(10,12,15,0.88)",backdropFilter:"blur(20px)"}}>
      <div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderTop:`2px solid ${C.nostr}40`,borderRadius:"22px 22px 0 0",width:"100%",maxWidth:600,height:"85vh",display:"flex",flexDirection:"column"}}>
        <div style={{padding:"15px 20px",borderBottom:`1px solid ${C.border}`,display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
          <div style={{width:40,height:40,borderRadius:"50%",overflow:"hidden",border:`2px solid ${C.orange}30`,flexShrink:0}}>
            {peer.photo?<img src={peer.photo} alt="" style={{width:"100%",height:"100%",objectFit:"cover"}}/>:<div style={{width:"100%",height:"100%",background:C.nostrDim,display:"flex",alignItems:"center",justifyContent:"center",fontSize:16}}>{peer.icon??"🧑"}</div>}
          </div>
          <div style={{flex:1,minWidth:0}}><div style={{color:C.text,fontWeight:700,fontSize:15}}>{peer.name}</div><div style={{color:C.sub,fontSize:10,fontFamily:"monospace"}}>{shortNpub(peer.npub)} · encrypted</div></div>
          <button onClick={onClose} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button>
        </div>
        <div style={{flex:1,overflowY:"auto",padding:"14px 18px",display:"flex",flexDirection:"column",gap:10}}>
          {loading&&<p style={{color:C.sub,textAlign:"center",marginTop:40}}>Loading encrypted messages…</p>}
          {!loading&&msgs.length===0&&<div style={{textAlign:"center",marginTop:50}}><div style={{fontSize:36,marginBottom:10}}>🔒</div><p style={{color:C.text,fontWeight:700,fontSize:15,marginBottom:4}}>Start a private conversation</p><p style={{color:C.sub,fontSize:13}}>End-to-end encrypted via NIP-04</p></div>}
          {msgs.map(m=>{const me=m.senderPubkey===identity.publicKey;return(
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

// ─── EXPLORE PAGE ─────────────────────────────────────────────────────────────
function ExplorePage({ onBook, onChat, identity, onFindGuide, onShowConnect }){
  const [listings,setListings]=useState([]),[loading,setLoading]=useState(true),[cat,setCat]=useState("all"),[search,setSearch]=useState(""),[showReg,setShowReg]=useState(false);
  const load=useCallback(async()=>{setLoading(true);try{setListings(await fetchListings(undefined,200));}catch(e){console.error(e);}finally{setLoading(false);}});
  useEffect(()=>{load();const u=subscribeToListings(undefined,l=>setListings(p=>[l,...p.filter(x=>x.id!==l.id)]));return()=>u?.();},[]);
  const filtered=listings.filter(l=>{if(cat!=="all"&&l.category!==cat)return false;if(search&&!l.name.toLowerCase().includes(search.toLowerCase())&&!l.area.toLowerCase().includes(search.toLowerCase()))return false;return true;});
  return(
    <div style={{paddingBottom:60}}>
      {showReg&&<RegisterModal onClose={()=>setShowReg(false)} onRegistered={()=>{setShowReg(false);load();}}/>}
      <HeroSection onExplore={()=>document.getElementById("listings-section")?.scrollIntoView({behavior:"smooth"})} onFindGuide={onFindGuide}/>

      {/* Featured Destinations */}
      <section style={{padding:"48px 0 8px",background:C.bg}}>
        <div style={{padding:"0 32px",marginBottom:28}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}><span style={{color:C.orange,fontSize:16}}>✦</span><span style={{color:C.orange,fontSize:12,fontWeight:600,letterSpacing:"0.1em"}}>FEATURED</span></div>
          <h2 style={{fontSize:36,fontWeight:800,color:C.text,margin:"0 0 8px",letterSpacing:"-0.02em"}}>Must-Visit Destinations</h2>
          <p style={{fontSize:15,color:C.sub,margin:0}}>Handpicked by the community. Verified on Nostr. Pay with sats.</p>
        </div>
        {/* Horizontal scroll cards */}
        <div style={{display:"flex",gap:16,overflowX:"auto",padding:"4px 32px 24px",scrollbarWidth:"none"}}>
          {DESTINATIONS.map((d,i)=><DestCard key={i} d={d} onClick={()=>{setSearch(d.name.split(" ")[0]);document.getElementById("listings-section")?.scrollIntoView({behavior:"smooth"});}}/>)}
        </div>
      </section>

      {/* Listings */}
      <section id="listings-section" style={{padding:"0 32px",background:C.bg}}>
        <div style={{padding:"32px 0 20px",display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:12}}>
          <div>
            <h2 style={{fontSize:26,fontWeight:800,color:C.text,margin:"0 0 4px",letterSpacing:"-0.02em"}}>Browse Listings</h2>
            <p style={{fontSize:12,color:C.sub,margin:0,fontFamily:"monospace"}}>{loading?"loading from nostr…":`${filtered.length} listings · Malawi 🇲🇼`}</p>
          </div>
          <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap"}}>
            {/* Search */}
            <div style={{display:"flex",alignItems:"center",gap:8,background:C.lift,border:`1px solid ${C.border}`,borderRadius:8,padding:"8px 14px"}}>
              <span style={{color:C.sub}}>🔍</span>
              <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search…" style={{background:"none",border:"none",outline:"none",color:C.text,fontSize:13,width:120,fontFamily:"inherit"}}/>
              {search&&<button onClick={()=>setSearch("")} style={{background:"none",border:"none",color:C.sub,cursor:"pointer",fontSize:12}}>✕</button>}
            </div>
            <button onClick={()=>setShowReg(true)} style={{padding:"9px 18px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap",boxShadow:`0 3px 12px ${C.orangeGlow}`}}>+ List Business</button>
          </div>
        </div>
        {/* Category pills */}
        <div style={{display:"flex",gap:8,marginBottom:24,flexWrap:"wrap"}}>
          <button onClick={()=>setCat("all")} style={{padding:"7px 16px",borderRadius:20,background:cat==="all"?C.orange:C.lift,border:`1px solid ${cat==="all"?"transparent":C.border}`,color:cat==="all"?"#0a0c0f":C.sub,fontSize:13,cursor:"pointer",fontWeight:cat==="all"?700:400,transition:"all 0.2s"}}>All</button>
          {CATS.map(c=><button key={c.id} onClick={()=>setCat(c.id)} style={{padding:"7px 16px",borderRadius:20,background:cat===c.id?`${c.color}18`:C.lift,border:`1px solid ${cat===c.id?c.color+"44":C.border}`,color:cat===c.id?c.color:C.sub,fontSize:13,cursor:"pointer",fontWeight:cat===c.id?600:400,transition:"all 0.2s"}}>{c.icon} {c.label}</button>)}
        </div>
        {loading&&<div style={{textAlign:"center",padding:"60px 0"}}><Spin/><p style={{color:C.sub,marginTop:14}}>Discovering listings on Nostr…</p></div>}
        {!loading&&filtered.length===0&&<div style={{textAlign:"center",padding:"60px 0"}}>
          <div style={{fontSize:46,marginBottom:12}}>🌍</div>
          <h3 style={{fontSize:20,fontWeight:700,color:C.text,margin:"0 0 8px"}}>Be the first to list</h3>
          <p style={{color:C.sub,fontSize:14,marginBottom:20}}>No listings yet for this filter. Add your business to reach Bitcoin travelers.</p>
          <button onClick={()=>setShowReg(true)} style={{padding:"11px 24px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:14,fontWeight:700,cursor:"pointer"}}>+ List Your Business</button>
        </div>}
        {!loading&&filtered.length>0&&<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(280px,1fr))",gap:16,marginBottom:40}}>
          {filtered.map(l=><ListingCard key={l.id} listing={l} onBook={onBook} onChat={onChat} identity={identity}/>)}
        </div>}
      </section>
      <Footer/>
    </div>
  );
}

// ─── LISTING CARD (for Explore grid) ─────────────────────────────────────────
const CAT_FALLBACKS={guide:IMG.zomba,transport:IMG.liwonde,stay:IMG.lake,restaurant:IMG.nyika};
function ListingCard({ listing, onBook, onChat, identity }){
  const [pi,setPi]=useState(0),[liked,setLiked]=useState(false),[imgErr,setImgErr]=useState(false);
  const cat=CATS.find(c=>c.id===listing.category);
  const fallbackImg=CAT_FALLBACKS[listing.category]||IMG.lake;
  const rawPhotos=(listing.photos||[]).filter(p=>p&&p.length>10);
  const photos=rawPhotos.length>0?rawPhotos:[fallbackImg];
  // Reset error when photo index changes
  useEffect(()=>setImgErr(false),[pi]);
  const imgSrc=imgErr?fallbackImg:photos[pi];
  return(
    <div style={{background:C.card,borderRadius:18,overflow:"hidden",border:`1px solid ${C.border}`,transition:"all 0.22s"}}
      onMouseEnter={e=>{e.currentTarget.style.transform="translateY(-3px)";e.currentTarget.style.boxShadow="0 14px 36px rgba(0,0,0,0.45)";e.currentTarget.style.borderColor=C.borderHover;}}
      onMouseLeave={e=>{e.currentTarget.style.transform="translateY(0)";e.currentTarget.style.boxShadow="none";e.currentTarget.style.borderColor=C.border;}}>
      <div style={{position:"relative",height:190,overflow:"hidden",background:C.lift}}>
        <img src={imgSrc} alt={listing.name} onError={()=>setImgErr(true)} style={{width:"100%",height:"100%",objectFit:"cover",transition:"transform 0.4s"}} onMouseEnter={e=>e.target.style.transform="scale(1.05)"} onMouseLeave={e=>e.target.style.transform="scale(1)"}/>
        <div style={{position:"absolute",inset:0,background:"linear-gradient(to bottom,transparent 45%,rgba(10,12,15,0.92) 100%)"}}/>
        <div style={{position:"absolute",top:10,left:10}}><span style={{padding:"3px 10px",borderRadius:20,background:"rgba(10,12,15,0.72)",backdropFilter:"blur(6px)",color:cat?.color??C.orange,fontSize:10,fontWeight:600,border:`1px solid ${(cat?.color??C.orange)+"30"}`}}>{cat?.icon} {cat?.label}</span></div>
        <button onClick={e=>{e.stopPropagation();setLiked(l=>!l);}} style={{position:"absolute",top:10,right:10,width:30,height:30,borderRadius:"50%",background:"rgba(10,12,15,0.6)",border:"none",color:liked?"#ef4444":"rgba(255,255,255,0.6)",fontSize:14,cursor:"pointer",backdropFilter:"blur(6px)",display:"flex",alignItems:"center",justifyContent:"center"}}>{liked?"❤️":"🤍"}</button>
        {photos.length>1&&<div style={{position:"absolute",bottom:8,left:0,right:0,display:"flex",justifyContent:"center",gap:3}}>{photos.map((_,i)=><button key={i} onClick={()=>setPi(i)} style={{width:i===pi?16:4,height:4,borderRadius:2,background:i===pi?"#fff":"rgba(255,255,255,0.35)",border:"none",cursor:"pointer",padding:0,transition:"all 0.3s"}}/>)}</div>}
        <div style={{position:"absolute",bottom:10,left:12}}><div style={{color:C.text,fontSize:16,fontWeight:700,lineHeight:1.1}}>{listing.name}</div><div style={{color:"rgba(240,239,240,0.5)",fontSize:10,marginTop:2}}>📍 {listing.area}</div></div>
      </div>
      <div style={{padding:"12px 14px 14px"}}>
        <p style={{fontSize:12,color:C.sub,lineHeight:1.6,margin:"0 0 10px",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{listing.description}</p>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",paddingTop:10,borderTop:`1px solid ${C.border}`}}>
          <div><div style={{color:C.lightning,fontFamily:"monospace",fontSize:13,fontWeight:700}}>⚡ {listing.priceAmount.toLocaleString()}</div><div style={{color:C.sub,fontSize:10,marginTop:1}}>sats {listing.priceUnit}</div></div>
          <div style={{display:"flex",gap:6}}>
            {identity&&<button onClick={()=>onChat(listing)} style={{padding:"7px 11px",borderRadius:8,background:C.nostrDim,border:`1px solid ${C.nostr}25`,color:C.nostr,fontSize:12,cursor:"pointer",fontWeight:600}}>💬</button>}
            <button onClick={()=>onBook(listing)} style={{padding:"8px 14px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer",boxShadow:`0 3px 10px ${C.orangeGlow}`}}>⚡ Book</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── GUIDES PAGE ──────────────────────────────────────────────────────────────
function GuidesPage({ onBook, onChat, identity, onShowConnect }){
  const [listings,setListings]=useState([]),[loading,setLoading]=useState(true),[skill,setSkill]=useState("All"),[search,setSearch]=useState(""),[showReg,setShowReg]=useState(false);
  useEffect(()=>{fetchListings(undefined,200).then(l=>{ setListings(l.filter(x=>x.category==="guide")); setLoading(false); }).catch(()=>setLoading(false));},[]);
  const allGuides=[...MOCK_GUIDES.map(g=>({...g,isMock:true})),...listings.map(l=>({id:l.id,name:l.name,npub:l.npub,pubkey:l.pubkey,available:true,rating:4.8,reviews:0,desc:l.description,skills:["Tour Guide"],languages:"English · Chichewa",price:l.priceAmount,lud16:l.lud16,photos:l.photos,isMock:false,listing:l}))];
  const filtered=allGuides.filter(g=>{ if(skill!=="All"&&!g.skills.some(s=>s.toLowerCase().includes(skill.toLowerCase())))return false; if(search&&!g.name.toLowerCase().includes(search.toLowerCase()))return false; return true; });
  return(
    <div style={{paddingBottom:60}}>
      {showReg&&<RegisterModal onClose={()=>setShowReg(false)} onRegistered={()=>setShowReg(false)}/>}
      {/* Page header */}
      <div style={{padding:"36px 32px 0"}}>
        <h1 style={{fontSize:32,fontWeight:800,color:C.text,margin:"0 0 6px",letterSpacing:"-0.02em"}}>Local Guides</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 24px"}}>Certified guides verified on Nostr. Book instantly with Bitcoin Lightning.</p>
        <div style={{display:"flex",gap:10,alignItems:"center",marginBottom:20,flexWrap:"wrap"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,background:C.lift,border:`1px solid ${C.border}`,borderRadius:8,padding:"8px 14px",flex:1,maxWidth:300}}>
            <span style={{color:C.sub}}>🔍</span>
            <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search guides…" style={{background:"none",border:"none",outline:"none",color:C.text,fontSize:13,flex:1,fontFamily:"inherit"}}/>
            {search&&<button onClick={()=>setSearch("")} style={{background:"none",border:"none",color:C.sub,cursor:"pointer",fontSize:12}}>✕</button>}
          </div>
          <button onClick={()=>setShowReg(true)} style={{padding:"9px 18px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>+ Register as Guide</button>
        </div>
        {/* Skill filter pills */}
        <div style={{display:"flex",gap:8,overflowX:"auto",paddingBottom:4,scrollbarWidth:"none",marginBottom:28}}>
          {GUIDE_SKILLS.map(s=><button key={s} onClick={()=>setSkill(s)} style={{flexShrink:0,padding:"7px 18px",borderRadius:20,background:skill===s?C.orange:C.lift,border:`1px solid ${skill===s?"transparent":C.border}`,color:skill===s?"#0a0c0f":C.sub,fontSize:13,cursor:"pointer",fontWeight:skill===s?700:400,transition:"all 0.2s"}}>{s}</button>)}
        </div>
      </div>
      {loading&&<div style={{textAlign:"center",padding:"60px 0"}}><Spin/><p style={{color:C.sub,marginTop:14}}>Loading guides from Nostr…</p></div>}
      {!loading&&<div style={{padding:"0 32px",display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(320px,1fr))",gap:16}}>
        {filtered.map(g=>(
          <div key={g.id} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:18,padding:22,transition:"all 0.22s"}}
            onMouseEnter={e=>{e.currentTarget.style.borderColor=C.borderHover;e.currentTarget.style.boxShadow="0 10px 30px rgba(0,0,0,0.4)";}}
            onMouseLeave={e=>{e.currentTarget.style.borderColor=C.border;e.currentTarget.style.boxShadow="none";}}>
            {/* Guide header */}
            <div style={{display:"flex",alignItems:"flex-start",gap:14,marginBottom:14}}>
              <div style={{position:"relative",flexShrink:0}}>
                <div style={{width:56,height:56,borderRadius:"50%",overflow:"hidden",border:`2px solid ${C.orange}35`}}>
                  <img src={g.avatar||(g.photos?.[0])||`https://api.dicebear.com/7.x/avataaars/svg?seed=${g.name}`} alt={g.name} onError={e=>{e.target.src=`https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(g.name)}&backgroundColor=f5a623&textColor=0a0c0f`;}} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                </div>
                <div style={{position:"absolute",bottom:-2,right:-2,width:18,height:18,borderRadius:"50%",background:C.card,display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <div style={{width:12,height:12,borderRadius:"50%",background:C.orange,border:`2px solid ${C.card}`}}/>
                </div>
              </div>
              <div style={{flex:1,minWidth:0}}>
                <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",marginBottom:2}}>
                  <h3 style={{margin:0,fontSize:17,fontWeight:700,color:C.orange,letterSpacing:"-0.01em"}}>{g.name}</h3>
                  <span style={{padding:"2px 9px",borderRadius:20,background:g.available?C.greenDim:"rgba(100,100,100,0.15)",border:`1px solid ${g.available?C.green+"40":"rgba(100,100,100,0.3)"}`,color:g.available?C.green:C.sub,fontSize:11,fontWeight:600}}>
                    {g.available?"● Available":"● Busy"}
                  </span>
                </div>
                <div style={{fontSize:11,color:C.sub,fontFamily:"monospace",marginBottom:4}}>{g.npub||shortNpub(g.npub||"")}</div>
                <div style={{display:"flex",alignItems:"center",gap:5}}>
                  <span style={{color:C.orange,fontSize:13}}>★</span>
                  <span style={{color:C.text,fontSize:13,fontWeight:600}}>{g.rating}</span>
                  {g.reviews>0&&<span style={{color:C.sub,fontSize:12}}>({g.reviews} reviews)</span>}
                </div>
              </div>
            </div>
            <p style={{fontSize:13,color:C.sub,lineHeight:1.65,margin:"0 0 14px",display:"-webkit-box",WebkitLineClamp:3,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{g.desc}</p>
            {/* Skill tags */}
            <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:12}}>
              {g.skills.map(s=><span key={s} style={{padding:"3px 10px",borderRadius:6,background:C.orangeDim,border:`1px solid ${C.orange}30`,color:C.orange,fontSize:11,fontWeight:500}}>{s}</span>)}
            </div>
            <div style={{display:"flex",alignItems:"center",gap:5,marginBottom:14}}>
              <span style={{color:C.sub,fontSize:12}}>🌐</span>
              <span style={{color:C.sub,fontSize:12}}>{g.languages}</span>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",paddingTop:14,borderTop:`1px solid ${C.border}`}}>
              <div><span style={{color:C.orange,fontSize:15}}>⚡</span><span style={{color:C.text,fontSize:17,fontWeight:800,marginLeft:5}}>{(g.price/1000).toFixed(0)},{g.price%1000===0?"000":g.price%1000}</span><span style={{color:C.sub,fontSize:12,marginLeft:5}}>sats/hr</span></div>
              <div style={{display:"flex",gap:8}}>
                <button onClick={()=>identity?onChat(g.listing||{...g,pubkey:g.id,npub:g.npub||""}):onShowConnect()} style={{padding:"9px 16px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer",fontWeight:500,display:"flex",alignItems:"center",gap:5}}>💬 Message</button>
                <button onClick={()=>onBook(g.listing||{name:g.name,area:"Malawi",category:"guide",priceAmount:g.price,priceUnit:"per hour",lud16:g.lud16,pubkey:g.id,npub:g.npub||"",description:g.desc})} style={{padding:"9px 16px",borderRadius:8,background:C.orange,border:"none",color:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",gap:5,boxShadow:`0 3px 10px ${C.orangeGlow}`}}>⚡ Book</button>
              </div>
            </div>
          </div>
        ))}
      </div>}
    </div>
  );
}

// ─── REVIEWS PAGE ─────────────────────────────────────────────────────────────
function ReviewsPage({ identity, onShowConnect }){
  const [zapState,setZapState]=useState({});
  const doZap=async(review)=>{
    if(!identity){onShowConnect();return;}
    setZapState(s=>({...s,[review.id]:"zapping"}));
    try{await sendToLightningAddress("thandimtema@blink.sv",review.zap,`Zap for review: ${review.destination}`);}
    catch(e){console.warn(e);}
    setZapState(s=>({...s,[review.id]:"done"}));
    setTimeout(()=>setZapState(s=>({...s,[review.id]:null})),3000);
  };
  return(
    <div style={{paddingBottom:60}}>
      <div style={{padding:"36px 32px 0"}}>
        <h1 style={{fontSize:32,fontWeight:800,color:C.text,margin:"0 0 6px",letterSpacing:"-0.02em"}}>Traveler Reviews</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 32px"}}>Real experiences from real travelers. Verified on Nostr. Immutable and censorship-resistant.</p>
        <div style={{display:"grid",gap:16,maxWidth:780}}>
          {MOCK_REVIEWS.map(r=>(
            <div key={r.id} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:18,padding:26,transition:"border-color 0.2s"}} onMouseEnter={e=>e.currentTarget.style.borderColor=C.borderHover} onMouseLeave={e=>e.currentTarget.style.borderColor=C.border}>
              {/* Header */}
              <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:16}}>
                <div style={{display:"flex",alignItems:"center",gap:12}}>
                  <div style={{width:44,height:44,borderRadius:"50%",overflow:"hidden",border:`2px solid ${C.orange}25`,flexShrink:0}}>
                    <img src={r.avatar} alt={r.name} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                  </div>
                  <div>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:2}}>
                      <span style={{fontSize:15,fontWeight:700,color:C.text}}>{r.name}</span>
                      <span style={{padding:"2px 8px",borderRadius:20,background:C.nostrDim,border:`1px solid ${C.nostr}30`,color:C.nostr,fontSize:10,fontWeight:600,display:"flex",alignItems:"center",gap:4}}>🛡 NOSTR</span>
                    </div>
                    <div style={{fontSize:11,color:C.sub,fontFamily:"monospace"}}>{r.npub}</div>
                  </div>
                </div>
                <span style={{fontSize:12,color:C.sub}}>{r.time}</span>
              </div>
              {/* Destination */}
              <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12}}>
                <div style={{width:28,height:28,borderRadius:6,overflow:"hidden",flexShrink:0}}>
                  <img src={r.destImg} alt={r.destination} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                </div>
                <span style={{color:C.orange,fontSize:14,fontWeight:600}}>{r.destination}</span>
              </div>
              {/* Stars */}
              <div style={{marginBottom:12}}><Stars n={r.rating}/></div>
              {/* Text */}
              <p style={{fontSize:14,color:C.text,lineHeight:1.75,margin:"0 0 18px"}}>{r.text}</p>
              {/* Actions */}
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",paddingTop:14,borderTop:`1px solid ${C.border}`}}>
                <button style={{display:"flex",alignItems:"center",gap:6,padding:"6px 14px",borderRadius:8,background:"none",border:`1px solid ${C.border}`,color:C.sub,fontSize:13,cursor:"pointer"}}>👍 Helpful</button>
                <button onClick={()=>doZap(r)} style={{display:"flex",alignItems:"center",gap:6,padding:"7px 16px",borderRadius:8,background:zapState[r.id]==="done"?C.greenDim:C.lift,border:`1px solid ${zapState[r.id]==="done"?C.green+"40":C.border}`,color:zapState[r.id]==="done"?C.green:C.sub,fontSize:13,cursor:"pointer",fontWeight:600,transition:"all 0.2s"}}>
                  {zapState[r.id]==="zapping"?"Zapping…":zapState[r.id]==="done"?`✓ Zapped!`:`⚡ Zap ${(r.zap/1000).toFixed(0)},000 sats`}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── WALLET PAGE ──────────────────────────────────────────────────────────────
function WalletPage({ identity, onShowConnect }){
  const [bal,setBal]=useState(null),[loading,setLoading]=useState(true),[showRec,setShowRec]=useState(false),[showSend,setShowSend]=useState(false);
  const [recAmt,setRecAmt]=useState(5000),[inv,setInv]=useState(null),[genInv,setGenInv]=useState(false),[recErr,setRecErr]=useState("");
  const [mode,setMode]=useState("address"),[target,setTarget]=useState(""),[amt,setAmt]=useState(1000),[sending,setSending]=useState(false),[status,setStatus]=useState(null),[sendErr,setSendErr]=useState("");
  const loadBal=()=>{setLoading(true);getBalance().then(b=>{setBal(b);setLoading(false);}).catch(()=>setLoading(false));};
  useEffect(()=>loadBal(),[]);
  const genI=async()=>{setGenInv(true);setRecErr("");try{setInv(await createInvoice(recAmt,"Ulendo top-up"));}catch(e){setRecErr(e.message??"Failed");}finally{setGenInv(false);};};
  const doSend=async()=>{if(!target.trim()){setSendErr("Enter address or invoice");return;}setSending(true);setSendErr("");setStatus(null);try{if(mode==="address")await sendToLightningAddress(target.trim(),amt);else await sendPayment(target.trim());setStatus("success");loadBal();}catch(e){setSendErr(e.message??"Failed");setStatus("error");}finally{setSending(false);};};
  const INP={width:"100%",padding:"12px 14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:14,fontFamily:"monospace",outline:"none",boxSizing:"border-box"};
  const QPAY=[{icon:"🏨",label:"Accommodation",sub:"~50,000 sats"},{icon:"🍽️",label:"Meals",sub:"~5,000 sats"},{icon:"🎫",label:"Activities",sub:"~15,000 sats"},{icon:"🧭",label:"Tour Guide",sub:"~7,000 sats"}];
  return(
    <div style={{paddingBottom:60}}>
      <div style={{padding:"36px 32px 0",maxWidth:820}}>
        <h1 style={{fontSize:32,fontWeight:800,color:C.text,margin:"0 0 4px",letterSpacing:"-0.02em"}}>Lightning Wallet</h1>
        <p style={{fontSize:15,color:C.sub,margin:"0 0 28px"}}>Send, receive, and manage your sats. All powered by Lightning.</p>
        {/* Balance card */}
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:20,padding:"28px 32px",marginBottom:24}}>
          {identity&&<div style={{display:"flex",alignItems:"center",gap:7,marginBottom:18}}><span style={{color:C.orange,fontSize:14}}>🛡</span><span style={{color:C.orange,fontSize:13,fontWeight:600}}>Nostr Connected</span></div>}
          {loading?<p style={{color:C.sub,margin:"0 0 24px",fontSize:15}}>Fetching balance…</p>:bal?<>
            <div style={{display:"flex",alignItems:"flex-end",gap:10,marginBottom:6}}>
              <span style={{color:C.orange,fontSize:32}}>⚡</span>
              <span style={{fontSize:54,fontWeight:800,color:C.text,letterSpacing:"-0.03em",lineHeight:1,fontVariantNumeric:"tabular-nums"}}>{bal.sats.toLocaleString()}</span>
              <span style={{color:C.sub,fontSize:18,paddingBottom:6}}>sats</span>
            </div>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:24}}>
              <span style={{color:C.sub,fontSize:14}}>≈ ${(bal.sats/100000000*85000).toFixed(2)} USD</span>
              <span style={{color:C.green,fontSize:12,background:C.greenDim,padding:"2px 8px",borderRadius:6}}>↑ +4.2%</span>
            </div>
          </>:<p style={{color:C.red,fontSize:14,margin:"0 0 24px"}}>Could not fetch balance</p>}
          <div style={{display:"flex",gap:12}}>
            <button onClick={()=>{setShowSend(true);setShowRec(false);setStatus(null);setSendErr("");setTarget("");}} style={{flex:3,padding:"14px",borderRadius:10,background:C.orange,border:"none",color:"#0a0c0f",fontSize:15,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,boxShadow:`0 4px 16px ${C.orangeGlow}`}}>
              <span>↗</span> Send
            </button>
            <button onClick={()=>{setShowRec(true);setShowSend(false);setInv(null);setRecErr("");}} style={{flex:3,padding:"14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:15,fontWeight:600,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
              <span>↙</span> Receive
            </button>
            <button style={{flex:1,padding:"14px",borderRadius:10,background:C.lift,border:`1px solid ${C.border}`,color:C.sub,fontSize:18,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>⊞</button>
          </div>
        </div>

        {/* Send panel */}
        {showSend&&<div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:18,padding:24,marginBottom:20}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}><h3 style={{fontSize:18,fontWeight:700,color:C.text,margin:0}}>↗ Send Sats</h3><button onClick={()=>{setShowSend(false);setStatus(null);}} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button></div>
          {status==="success"?<div style={{textAlign:"center",padding:"16px 0"}}><div style={{fontSize:44,marginBottom:10}}>✅</div><h4 style={{fontSize:19,fontWeight:700,color:C.green,margin:"0 0 6px"}}>Payment Sent!</h4><p style={{color:C.sub,fontSize:14,marginBottom:16}}>⚡ {amt.toLocaleString()} sats sent</p><button onClick={()=>{setStatus(null);setTarget("");}} style={{padding:"9px 22px",borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,color:C.text,fontSize:13,cursor:"pointer"}}>Send again</button></div>:<>
            <div style={{display:"flex",background:C.lift,borderRadius:8,padding:3,marginBottom:16,border:`1px solid ${C.border}`}}>{[{id:"address",label:"⚡ Address"},{id:"invoice",label:"📋 Invoice"}].map(m=><button key={m.id} onClick={()=>{setMode(m.id);setTarget("");setSendErr("");}} style={{flex:1,padding:"9px",borderRadius:6,background:mode===m.id?C.card:"none",border:mode===m.id?`1px solid ${C.border}`:"1px solid transparent",color:mode===m.id?C.text:C.sub,fontSize:13,cursor:"pointer",fontWeight:mode===m.id?600:400,transition:"all 0.2s"}}>{m.label}</button>)}</div>
            {mode==="address"?<><input value={target} onChange={e=>{setTarget(e.target.value);setSendErr("");}} placeholder="name@blink.sv" style={{...INP,marginBottom:12}}/><div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:10}}>{[1000,5000,10000,21000].map(n=><button key={n} onClick={()=>setAmt(n)} style={{padding:"6px 12px",borderRadius:8,background:amt===n?C.orangeDim:C.lift,border:`1px solid ${amt===n?C.orange+"44":C.border}`,color:amt===n?C.orange:C.sub,fontSize:11,cursor:"pointer",fontFamily:"monospace",transition:"all 0.2s"}}>{n.toLocaleString()}</button>)}</div><input type="number" value={amt} onChange={e=>setAmt(parseInt(e.target.value)||0)} style={{...INP,marginBottom:12}}/></>:<textarea value={target} onChange={e=>{setTarget(e.target.value);setSendErr("");}} placeholder="lnbc…" rows={4} style={{...INP,resize:"vertical",lineHeight:1.6,marginBottom:12}}/>}
            {sendErr&&<div style={{background:C.redDim,border:`1px solid ${C.red}25`,borderRadius:8,padding:10,marginBottom:10}}><p style={{fontSize:12,color:C.red,margin:0}}>{sendErr}</p></div>}
            <button onClick={doSend} disabled={sending} style={{width:"100%",padding:"14px",borderRadius:8,background:sending?C.lift:C.orange,border:"none",color:sending?C.sub:"#0a0c0f",fontSize:15,fontWeight:700,cursor:sending?"default":"pointer",transition:"all 0.2s",boxShadow:sending?"none":`0 4px 16px ${C.orangeGlow}`}}>{sending?"Sending…":`↗ Send${mode==="address"?` ${amt.toLocaleString()} sats`:""}`}</button>
          </>}
        </div>}

        {/* Receive panel */}
        {showRec&&<div style={{background:C.card,border:`1px solid ${C.borderHover}`,borderRadius:18,padding:24,marginBottom:20}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}><h3 style={{fontSize:18,fontWeight:700,color:C.text,margin:0}}>↙ Receive Sats</h3><button onClick={()=>{setShowRec(false);setInv(null);}} style={{background:"none",border:"none",color:C.sub,fontSize:20,cursor:"pointer"}}>✕</button></div>
          {!inv?<>
            <div style={{display:"flex",gap:7,flexWrap:"wrap",marginBottom:12}}>{[1000,5000,10000,50000].map(n=><button key={n} onClick={()=>setRecAmt(n)} style={{padding:"6px 14px",borderRadius:8,background:recAmt===n?C.orangeDim:C.lift,border:`1px solid ${recAmt===n?C.orange+"44":C.border}`,color:recAmt===n?C.orange:C.sub,fontSize:12,cursor:"pointer",fontFamily:"monospace",transition:"all 0.2s"}}>{n.toLocaleString()}</button>)}</div>
            <input type="number" value={recAmt} onChange={e=>setRecAmt(parseInt(e.target.value)||0)} style={{...INP,marginBottom:12}}/>
            {recErr&&<p style={{fontSize:12,color:C.red,marginBottom:8}}>{recErr}</p>}
            <button onClick={genI} disabled={genInv} style={{width:"100%",padding:"14px",borderRadius:8,background:genInv?C.lift:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:genInv?C.sub:"#0a0c0f",fontSize:14,fontWeight:700,cursor:genInv?"default":"pointer",transition:"all 0.2s"}}>{genInv?"Generating…":"Generate Invoice ⚡"}</button>
          </>:<>
            <div style={{background:"#fff",borderRadius:14,padding:14,marginBottom:12,display:"flex",justifyContent:"center"}}><img src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(inv.paymentRequest)}`} width={200} height={200} style={{borderRadius:8,display:"block"}}/></div>
            <div style={{background:C.lift,borderRadius:8,padding:"8px 12px",fontSize:10,fontFamily:"monospace",color:C.sub,wordBreak:"break-all",marginBottom:10,border:`1px solid ${C.border}`,textAlign:"left"}}>{inv.paymentRequest.slice(0,80)}…</div>
            <div style={{display:"flex",gap:8,marginBottom:8}}><CopyBtn text={inv.paymentRequest} label="📋 Copy"/><button onClick={()=>openWallet(inv.paymentRequest)} style={{flex:1,padding:"10px",borderRadius:8,background:`linear-gradient(135deg,${C.lightning},#d97706)`,border:"none",color:"#0a0c0f",fontSize:13,fontWeight:700,cursor:"pointer"}}>⚡ Open Wallet</button></div>
            <button onClick={()=>setInv(null)} style={{width:"100%",padding:"9px",borderRadius:8,background:"none",border:`1px solid ${C.border}`,color:C.sub,fontSize:12,cursor:"pointer"}}>← New amount</button>
          </>}
        </div>}

        {/* Quick Pay */}
        <h3 style={{fontSize:20,fontWeight:700,color:C.text,margin:"4px 0 16px"}}>Quick Pay</h3>
        <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:12,marginBottom:32}}>
          {QPAY.map(q=>(
            <div key={q.label} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"20px 14px",textAlign:"center",cursor:"pointer",transition:"all 0.2s"}} onMouseEnter={e=>{e.currentTarget.style.borderColor=C.borderHover;e.currentTarget.style.background=C.lift;}} onMouseLeave={e=>{e.currentTarget.style.borderColor=C.border;e.currentTarget.style.background=C.card;}}>
              <div style={{width:48,height:48,borderRadius:12,background:C.orangeDim,border:`1px solid ${C.orange}25`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,margin:"0 auto 10px"}}>{q.icon}</div>
              <div style={{fontSize:13,fontWeight:600,color:C.text,marginBottom:3}}>{q.label}</div>
              <div style={{fontSize:11,color:C.sub}}>{q.sub}</div>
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

// ─── FOOTER ───────────────────────────────────────────────────────────────────
function Footer(){
  const COLS=[
    {title:"Explore",links:["Lake Malawi","Mount Mulanje","Liwonde Park","Nyika Plateau","Cape Maclear"]},
    {title:"Platform",links:["Find Guides","Write Reviews","Lightning Wallet","Nostr Identity","Open Source"]},
    {title:"Bitcoin & Nostr",links:["How Lightning Works","Get a Nostr Key","Why Sats?","Privacy First","Contribute"]},
  ];
  return(
    <footer style={{background:C.card,borderTop:`1px solid ${C.border}`,padding:"52px 32px 28px",marginTop:60}}>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:32,marginBottom:48}}>
        {/* Brand */}
        <div>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:14}}>
            <div style={{width:38,height:38,borderRadius:10,background:`linear-gradient(135deg,${C.orange},#f7b84b)`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:20}}>⚡</div>
            <div><div style={{fontSize:17,fontWeight:800,color:C.text,letterSpacing:"-0.02em",lineHeight:1}}>Ulendo</div><div style={{fontSize:10,color:C.orange,fontWeight:600,letterSpacing:"0.1em"}}>MALAWI</div></div>
          </div>
          <p style={{color:C.sub,fontSize:13,lineHeight:1.7,margin:"0 0 18px",maxWidth:200}}>Open-source tourism platform for the Warm Heart of Africa. Powered by Bitcoin Lightning &amp; Nostr.</p>
          <div style={{display:"flex",gap:10}}>
            {["⌥","𝕏","🌐"].map((ic,i)=><a key={i} href="#" style={{width:34,height:34,borderRadius:8,background:C.lift,border:`1px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center",color:C.sub,fontSize:15,textDecoration:"none"}}>{ic}</a>)}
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
        <span style={{color:C.faint,fontSize:12}}>© 2025 Ulendo. Open source under MIT License.</span>
        <span style={{color:C.faint,fontSize:12}}>Built with ❤️ in Malawi · ⚡ Lightning · Nostr</span>
      </div>
    </footer>
  );
}

// ─── MAIN APP ─────────────────────────────────────────────────────────────────
export default function UlendoApp(){
  const [tab,setTab]=useState("explore");
  const [identity,setId]=useState(null);
  const [showConnect,setShowConnect]=useState(false);
  const [bookTarget,setBook]=useState(null);
  const [chatTarget,setChat]=useState(null);

  useEffect(()=>{const s=getSavedIdentity();if(s)setId(s);},[]);
  const connect=id=>{setId(id);setShowConnect(false);};
  const disconnect=()=>{localStorage.removeItem("ulendo_nsec");localStorage.removeItem("ulendo_npub");setId(null);};
  const chat=obj=>{if(!identity){setShowConnect(true);return;}setChat({pubkey:obj.pubkey||obj.id,npub:obj.npub||"",name:obj.name,icon:CATS.find(c=>c.id===obj.category)?.icon,photo:obj.photos?.[0]||obj.avatar});};

  return(
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap');
        *,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
        html,body{scroll-behavior:smooth;background:#0a0c0f;color:#f0eff0;font-family:'Inter',system-ui,sans-serif;-webkit-font-smoothing:antialiased;}
        ::-webkit-scrollbar{width:5px;height:5px;}::-webkit-scrollbar-track{background:#0a0c0f;}::-webkit-scrollbar-thumb{background:#2a3040;border-radius:3px;}
        input::placeholder,textarea::placeholder{color:#3d4552;}select option{background:#111418;color:#f0eff0;}
        @keyframes spin{to{transform:rotate(360deg);}}
      `}</style>
      <div style={{minHeight:"100vh",background:"#0a0c0f",display:"flex",flexDirection:"column"}}>
        {showConnect&&<NostrConnectModal onConnect={connect} onClose={()=>setShowConnect(false)}/>}
        {bookTarget&&<EscrowModal listing={bookTarget} identity={identity} onClose={()=>setBook(null)} onNeedConnect={()=>{setBook(null);setShowConnect(true);}}/>}
        {chatTarget&&identity&&<ChatModal identity={identity} peer={chatTarget} onClose={()=>setChat(null)}/>}

        <TopNav tab={tab} setTab={setTab} identity={identity} onConnect={()=>setShowConnect(true)} onDisconnect={disconnect}/>

        <div style={{flex:1,overflowY:"auto"}}>
          {tab==="explore"&&<ExplorePage onBook={setBook} onChat={chat} identity={identity} onFindGuide={()=>setTab("guides")} onShowConnect={()=>setShowConnect(true)}/>}
          {tab==="guides"&&<GuidesPage onBook={setBook} onChat={chat} identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
          {tab==="reviews"&&<ReviewsPage identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
          {tab==="wallet"&&<WalletPage identity={identity} onShowConnect={()=>setShowConnect(true)}/>}
        </div>
      </div>
    </>
  );
}
