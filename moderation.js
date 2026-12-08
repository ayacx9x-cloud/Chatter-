// Name moderation (usernames and display names), plus a separate, much narrower check for chat messages.
// Chat messages are only checked for sexual words and comments (see checkMessage at the bottom):
// swearing, insults and slang are allowed in chats.
//
// How it works (rule-based, runs on the server, no outside service):
//  1. The name is normalised: lower-cased, accents removed, look-alike symbols and digits mapped to letters
//     (0→o, 1→i, @→a, $→s ...), separators removed, repeated letters collapsed, common phonetic spellings folded.
//  2. The script of each part is detected (Latin, Devanagari, Arabic/Urdu, Gurmukhi, Bengali, Tamil, ...)
//     and the matching word lists are applied.
//  3. Three tiers keep false positives down:
//       STRONG  – blocked anywhere inside a name (words that almost never occur inside real names)
//       TOKEN   – blocked only as a whole word (so "Harshit", "Dikshit", "Essex", "Nazir" stay allowed)
//       FLAG    – allowed, but queued for an administrator to review (words that are also real names)
//  4. An allow-list protects real names that happen to contain a blocked sequence.
// Administrators can add their own blocked/allowed words from the dashboard (stored in the database).
//
// The lists below are offensive by nature: they are what the filter looks for.

const LEET = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i", "+": "t", "€": "e", "£": "l", "|": "i", "ß": "ss" };

const leet = (s) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[01345678@$!+€£|ß]/g, (c) => LEET[c] || c);
// Phonetic fold for Latin text: applied to names AND list entries, so both sides always agree.
const fold = (s) => s.replace(/ph/g, "f").replace(/w/g, "v").replace(/oo/g, "u").replace(/ee/g, "i").replace(/(.)\1+/g, "$1");

// Non-Latin scripts: strip spaces/punctuation/digits and normalise common spelling variants.
function native(s) {
  return s.normalize("NFD").toLowerCase()
    .replace(/[\s\p{P}\p{S}\d_​-‏ـً-़়਼ٰٟ]/gu, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/ک/g, "ك").replace(/ی/g, "ي")
    .replace(/ू/g, "ु").replace(/ी/g, "ि").replace(/ँ/g, "ं").replace(/ё/g, "е")
    .replace(/(.)\1+/gu, "$1");
}

const words = (s) => s.trim().split(/\s+/).filter(Boolean);

// ---------- Latin-script lists (English, Hinglish, romanised Indian languages, European languages ...)
const STRONG = {
  abusive: words(`
    fuck fvck fuxk fcuk motherfuck bitch biatch cunt whore slut pussy asshole arsehole bastard dickhead cocksucker
    blowjob handjob dildo penis vagina porno pornhub pornstar wanker jerkoff cumshot gangbang bullshit shithead dipshit
    chutiya chutia chutya chutiye chutiyapa chutmar chod chudai chudwa chudne bhosd bhosad bhosri bsdk gandu gandfat gandmar
    lavda lauda lavde lavdu lodu haramzad haramkhor haramjad bhadw randibaz randike randiki randikab kuttekabach kuttekapil kutiyaka
    makichut makilavd makibhos kelavd kelaud kelund kelod terimaki teribhenki terimaka madarjat jhatu jhantu chinal chhinal
    khanki bokachod pencho thevdiya thevidiya tevdiya ngotha thayoli purimon punda lanja dengey dengutha erripuk
    zavadya zhavadya bhikarchot aaizav aizavli bolimag sulemag bosudi ninamman
    sharmouta sharmuta sharmoota kusumak kosomak kusomak kusemak kosemak manyak manyook ibnelkalb ibnalkalb ibnsharm
    hijodeputa hijueputa hijoeputa putamadre granputa pendejo cabron mierda gilipollas maricon chingad culero
    putain salope connard connasse encule filsdepute tagueule niquetamere batard couill
    scheiss arschloch fotze hurensohn wichser schlampe ficken fickdich schwuchtel missgeburt
    vaffanculo stronzo puttana coglione minchia caralho fodase fodete filhodaputa filhadaputa buceta cuzao
    blyat bliat blyad pizda pidor mudak nahui nahuy zalupa gandon dolboeb
    orospu siktir sikerim sikeyim aminakoy yarrak pezevenk
    bangsat kontol ngentot pukimak lancau cibai putangina tangina tarantado pakyu madarjende koskesh caonima`),
  hateful: words(`
    nigger nigga faggot tranny retard hitler heilhitler whitepower chingchong sandnigger wetback towelhead raghead`),
  threatening: words(`
    killyou killyourself ikillyou iwillkill rapeyou rapist molest pedophile paedophile pedofile deathto bombyou shootyou
    murderyou terrorist`),
};
const TOKEN = words(`
  shit shite shitty ass arse asses cum sex sexy sexi porn nazi rape raped raper fag fags tit tits titty boobs anal anus
  milf pedo paedo kys horny nude nudes thot twat fuk fuq fck fucc
  chut choot chutad gand gaand loda lulli kutta kutte kutiya kutia kamina kamine harami suar suwar jhant jhaat hijra hijda
  bkl mkc tmkc mkb bkc randwa rundi bhangi kanjar kanjri katua katwa fudi phuddi zav zavli lodo pikina myre myru mairu
  thendi koothi puku jende
  puta puto putas putos pute merde merda nique fick arsch hure spast troia foda viado gago memek anjing amk ibne fdp joder
  salaud pidar ebat cyka`);
// Compared without the phonetic fold, because the folded form collides with ordinary names.
const TOKEN_EXACT = words(`xxx kkk tatti nutte porra cazzo zorra tapette fuddi`);
// Also real names or ordinary words in some language: allowed, but sent to the review queue.
const FLAG = words(`dick cock lund randi lode laude gandi chamar bc mc magi verga suka chakka paki coon spic chink kike prick kutti`);
// Real names that contain a STRONG sequence.
const ALLOW = words(`
  scunthorpe slutsk nigeria nigerien nigam pundalik pundarik lanjewar lanjekar chodankar choden chodhary chodhury
  chodavarapu chudasama`);

// ---------- Native-script lists (matched anywhere in the name)
const NATIVE = words(`
  चूतिया चुतिया चूतिये चोद चुद भोसड़ भोसडी भोसरी गांडू गाँडू गांड लंड लौड़ा लवड़ा लौड़े रंडी रांड हरामी हरामज़ाद हरामखोर
  कुतिया कुत्ते कमीना कमीने भड़वा भड़वे झांट झाँट छिनाल टट्टी हिजड़ा झवाड्या झवणे भिकारचोट आईझव गांडीत
  چوتیا چوتیے چود بھوسڑ گانڈو گانڈ لنڈ لوڑا لوڑے رنڈی حرامی حرامزاد کتیا کمینہ کمینے بھڑوا ہیجڑا کنجر
  كسمك كسامك كسختك شرموط منيوك متناك ابنالكلب ابنالقحبة قحبة طيز
  جنده مادرجنده کونی کسکش
  ਭੈਣਚੋਦ ਭੇਣਚੋਦ ਚੋਦ ਚੂਤੀਆ ਲੰਡ ਲੁੱਲੀ ਫੁੱਦੀ ਕੁੱਤੀ ਹਰਾਮੀ ਕੰਜਰ ਗਾਂਡੂ
  চোদ চুদ খানকি মাগি মাগী বোকাচোদা বেশ্যা হারামি ভোদা
  புண்டை புண்ட தேவடியா தேவிடியா ஓத்தா ஒத்தா கூதி சுன்னி ங்கோத்தா
  లంజ పూకు మొడ్డ దెంగు దెంగ ఎర్రిపూక నాకొడక
  ચોદ ભોસડ લોડો લોડા ગાંડ રાંડ હરામી
  പൂറ് പൂറി തായോളി മൈര് മൈരു മൈരൻ കുണ്ണ തെണ്ടി കൂത്തിച്ചി
  ತುಲ್ಲು ತುಣ್ಣೆ ಸೂಳೆ ಬೋಳಿಮಗ ಬೋಸುಡಿ ಸೂಳೆಮಗ
  сука сучка блять блядь бляд хуй хуе пизд ебат ёбан ебан пидор пидар мудак гандон залуп долбоеб шлюха
  操你妈 傻逼 他妈的 草泥马 婊子 씨발 시발 병신 개새끼 זונה כוסאמק ควย เหี้ย เย็ด`);

const SCRIPTS = [
  ["Devanagari", /\p{Script=Devanagari}/u], ["Arabic", /\p{Script=Arabic}/u], ["Gurmukhi", /\p{Script=Gurmukhi}/u],
  ["Bengali", /\p{Script=Bengali}/u], ["Tamil", /\p{Script=Tamil}/u], ["Telugu", /\p{Script=Telugu}/u],
  ["Gujarati", /\p{Script=Gujarati}/u], ["Malayalam", /\p{Script=Malayalam}/u], ["Kannada", /\p{Script=Kannada}/u],
  ["Cyrillic", /\p{Script=Cyrillic}/u], ["Han", /\p{Script=Han}/u], ["Hangul", /\p{Script=Hangul}/u],
  ["Hebrew", /\p{Script=Hebrew}/u], ["Thai", /\p{Script=Thai}/u], ["Latin", /\p{Script=Latin}/u],
];
const scriptsOf = (s) => SCRIPTS.filter(([, re]) => re.test(s)).map(([n]) => n);

// ---------- compiled lists
let C = null;
function compile(custom = []) {
  const strong = [];
  for (const [reason, list] of Object.entries(STRONG)) for (const w of list) strong.push([fold(leet(w)), reason]);
  const token = new Set(TOKEN.map((w) => fold(leet(w))));
  const tokenExact = new Set(TOKEN_EXACT);
  const flag = new Set(FLAG.map((w) => fold(leet(w))));
  const allow = ALLOW.map((w) => fold(leet(w)));
  const nat = NATIVE.map(native).filter(Boolean);
  const allowTokens = new Set();
  for (const { word, kind } of custom) {
    const lat = fold(leet(word).replace(/[^a-z]/g, ""));
    const n = native(word);
    if (kind === "block") {
      if (lat.length >= 3) { strong.push([lat, "blocked by an administrator"]); token.add(lat); }
      else if (lat) token.add(lat);
      if (n && !/^[a-z]*$/.test(n)) nat.push(n);
    } else if (lat) { allow.push(lat); allowTokens.add(lat); }
  }
  C = { strong, token, tokenExact, flag, allow: allow.sort((a, b) => b.length - a.length), nat, allowTokens };
}
compile();

// Returns { verdict: "ok" | "flag" | "reject", reason, scripts }
function check(text) {
  const raw = String(text ?? "");
  const scripts = scriptsOf(raw);
  const out = (verdict, reason = "") => ({ verdict, reason, scripts });

  // Native scripts
  const n = native(raw);
  for (const w of C.nat) if (n.includes(w)) return out("reject", "abusive");

  // Latin: whole words (pieces written as single letters, like "s.h.i.t", are glued back together first)
  const pieces = leet(raw).split(/[^a-z]+/).filter(Boolean);
  const tokens = [], spelled = [];
  let run = "";
  const flush = () => { if (run) { tokens.push(run); if (run.length >= 4) spelled.push(fold(run)); run = ""; } };
  for (const p of pieces) {
    if (p.length === 1) { run += p; continue; }
    flush();
    tokens.push(p);
  }
  flush();
  // A word spelled out letter by letter inside a longer name ("x_s.h.i.t_x")
  for (const sp of spelled) for (const w of C.token) if (w.length >= 4 && sp.includes(w)) return out("reject", "abusive");
  const joinedRaw = pieces.join("");
  const joined = fold(joinedRaw);
  const candidates = [...tokens, joinedRaw];
  let flagged = "";
  for (const t of candidates) {
    const f = fold(t);
    if (C.allowTokens.has(f)) continue;
    if (C.tokenExact.has(t) || C.tokenExact.has(t.replace(/(.)\1{2,}/g, "$1$1$1"))) return out("reject", "abusive");
    if (C.token.has(f)) return out("reject", "abusive");
    if (C.flag.has(f)) flagged = "needs review";
  }
  // Latin: sequences blocked anywhere, after removing protected real names
  let body = joined;
  for (const a of C.allow) body = body.split(a).join(" ");
  for (const [w, reason] of C.strong) if (body.includes(w)) return out("reject", reason);

  return flagged ? out("flag", flagged) : out("ok");
}

// Checks each part of a name separately, then the parts together (to catch a word split across fields).
// A hit that only appears when the parts are joined is flagged for review instead of rejected.
function checkName(parts) {
  let worst = { verdict: "ok", reason: "", scripts: [] };
  for (const p of parts) {
    const r = check(p);
    if (r.verdict === "reject") return r;
    if (r.verdict === "flag") worst = r;
  }
  if (parts.length > 1) {
    const all = check(parts.join(""));
    if (all.verdict === "reject") return { ...all, verdict: "flag", reason: "possible split word: " + all.reason };
  }
  return worst;
}

// ---------- chat messages: sexual content only
// Whole words, so "Essex", "analysis", "document" and ordinary swearing are untouched.
const SEX_WORDS = new Set(words(`
  sex sexy sexting sext sexchat porn porno pornhub nude nudes boob boobs tits titties pussy penis vagina cum cumming cumshot
  horny masturbate masturbating masturbation orgasm anal dildo blowjob handjob hentai nsfw xxx fingering deepthroat
  chudai chudwa chudna chodna chut choot lund nangi`).map((w) => fold(leet(w))));
const SEX_PHRASES = words(`
  send_nudes send_nude send_pics_of_your suck_my lick_my sit_on_my fuck_me wanna_fuck want_to_fuck lets_fuck let_s_fuck
  fuck_you_hard make_me_cum make_you_cum my_dick your_dick dick_pic big_cock my_cock your_cock your_pussy your_boobs
  your_tits show_me_your_body show_your_body take_off_your get_naked sleep_with_me have_sex sex_kar lund_chus chut_de
  chodna_hai chodunga chodungi`).map((p) => " " + p.split("_").map((w) => fold(leet(w))).join(" ") + " ");
const SEX_NATIVE = words(`सेक्स चुदाई चूत चुत लंड नंगी سیکس چدائی`).map(native);

// true when a chat message contains sexual words or comments
function checkMessage(text) {
  const raw = String(text ?? "");
  const n = native(raw);
  for (const w of SEX_NATIVE) if (n.includes(w)) return true;
  const variants = [raw.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, ""), leet(raw)];
  for (const v of variants) {
    const tokens = v.split(/[^a-z]+/).filter(Boolean).map(fold);
    for (const t of tokens) if (SEX_WORDS.has(t)) return true;
    const line = " " + tokens.join(" ") + " ";
    for (const p of SEX_PHRASES) if (line.includes(p)) return true;
    // spelled out with separators: "s e x", "p.o.r.n"
    const glued = v.replace(/\b([a-z])[\s.\-_*]+(?=[a-z]\b)/g, "$1").split(/[^a-z]+/).filter(Boolean).map(fold);
    for (const t of glued) if (SEX_WORDS.has(t)) return true;
  }
  return false;
}

module.exports = { check, checkName, checkMessage, compile, scriptsOf };
