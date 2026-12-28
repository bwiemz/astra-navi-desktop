/** The parts every view of the station's page is put together from: buttons, cards, lists, sheets. */
export const STATION_KIT_STYLE = String.raw`
/* ----- Base ----- */
*,
*::before,
*::after {
  box-sizing: border-box;
}
html,
body {
  margin: 0;
  height: 100%;
}
html {
  -webkit-text-size-adjust: 100%;
  background: var(--bg);
}
body {
  overflow: hidden;
  background: radial-gradient(130% 55% at 50% -12%, var(--bg-hi), transparent) var(--bg);
  color: var(--text);
  font-family: var(--font-body);
  font-size: var(--t-body);
  font-weight: var(--w-body);
  line-height: var(--lh-body);
}
h1,
h2,
h3,
h4,
p,
ul,
ol,
dl,
dd,
pre,
table {
  margin: 0;
  padding: 0;
}
h1,
h2,
h3 {
  font-weight: var(--w-title);
  line-height: var(--lh-tight);
  text-wrap: balance;
}
ul,
ol {
  list-style: none;
}
p,
li,
dd {
  text-wrap: pretty;
}
button,
input,
select,
textarea {
  color: inherit;
  font: inherit;
}
button {
  border: 0;
  background: none;
  cursor: pointer;
}
strong,
b {
  font-weight: var(--w-strong);
}
[hidden] {
  display: none !important;
}
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.i {
  flex: none;
  width: 1.25rem;
  height: 1.25rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.i-s {
  width: 1rem;
  height: 1rem;
  stroke-width: 2;
}
:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.sub {
  color: var(--text-2);
  font-size: var(--t-small);
}
.meta {
  color: var(--text-3);
  font-size: var(--t-meta);
}
.tone-danger {
  color: var(--danger);
}

/* ----- Buttons and fields ----- */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--s-2);
  min-height: var(--tap);
  padding: 6px 18px;
  border-radius: var(--r-btn);
  background: var(--quiet);
  color: var(--text);
  font-weight: var(--w-strong);
  line-height: 1.25rem;
  text-align: center;
  transition: background var(--fast);
}
.btn:hover {
  background: var(--quiet-hi);
}
.btn-main {
  background: var(--accent-fill);
  color: var(--accent-ink);
}
.btn-main:hover {
  background: var(--accent-fill-hi);
}
.btn-plain {
  background: transparent;
  color: var(--text-2);
}
.btn-plain:hover {
  color: var(--text);
}
/* Answers a question of hers. Amber is never used for anything else that can be pressed. */
.btn-ask {
  background: var(--warn-soft);
  color: var(--warn);
}
.btn-danger {
  background: transparent;
  color: var(--danger);
}
.btn-danger:hover {
  background: var(--danger-soft);
}
/* The yes to something that cannot be undone: never the inviting colour. */
.btn-final,
.btn-final:hover {
  background: var(--danger-soft);
  color: var(--danger);
}
.btn:disabled,
.btn[aria-disabled="true"] {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--line-strong);
  color: var(--text-3);
  cursor: default;
}
.btn-wide {
  width: 100%;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
/* A round icon button: full size to the finger, quiet to the eye. */
.icon-btn {
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  width: var(--tap);
  height: var(--tap);
  padding: 0;
  border-radius: var(--r-full);
  color: var(--text-2);
}
.icon-btn:hover {
  background: var(--quiet);
  color: var(--text);
}
.icon-btn .i,
.round .i {
  width: min(1.5rem, 28px);
  height: min(1.5rem, 28px);
}
.input {
  width: 100%;
  min-height: var(--tap);
  padding: 6px 14px;
  border: 1px solid var(--field-line);
  border-radius: var(--r-m);
  background: var(--field);
  color: var(--text);
}
::placeholder {
  color: var(--text-3);
  opacity: 1;
}
.input:focus {
  border-color: var(--accent);
  outline: 1px solid var(--accent);
  outline-offset: 0;
}
/* On and off. The knob also moves, so it never depends on colour alone. */
.switch {
  position: relative;
  flex: none;
  display: inline-block;
  width: 48px;
  height: 28px;
}
.switch input {
  position: absolute;
  inset: calc((var(--tap) - 28px) / -2) 0;
  width: 100%;
  height: var(--tap);
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.switch span {
  position: absolute;
  inset: 0;
  border: 1px solid var(--field-line);
  border-radius: var(--r-full);
  background: var(--field);
  pointer-events: none;
  transition: background var(--fast);
}
.switch span::after {
  content: "";
  position: absolute;
  top: 4px;
  left: 4px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--text-3);
  transition: transform var(--calm) var(--ease);
}
.switch input:checked + span {
  border-color: var(--accent-fill);
  background: var(--accent-fill);
}
.switch input:checked + span::after {
  background: var(--accent-ink);
  transform: translateX(20px);
}
.switch input:focus-visible + span {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
/* One word about a thing, never a button. */
.tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 9px;
  border-radius: var(--r-full);
  background: var(--quiet);
  color: var(--text-2);
  font-size: var(--t-meta);
  line-height: 1.55;
}

/* ----- Her: portrait, ring, light ----- */
/* The small portrait. Its ring says how she is, with and without colour or motion:
   whole = here, open and turning = thinking, double = listening or speaking, dashed = away. */
.portrait {
  position: relative;
  flex: none;
  display: block;
  width: 36px;
  height: 36px;
  margin: 4px;
  border-radius: 50%;
  background: radial-gradient(circle at 50% 25%, var(--disc-hi), var(--disc-lo));
}
.portrait :is(img, canvas) {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
}
.portrait::before {
  content: "";
  position: absolute;
  inset: -4px;
  border: 2px solid rgb(var(--mood) / 95%);
  border-radius: 50%;
}
.portrait[data-state="thinking"]::before {
  border-right-color: transparent;
  animation: turn 1.4s linear infinite;
}
.portrait:is([data-state="listening"], [data-state="speaking"])::after {
  content: "";
  position: absolute;
  inset: -8px;
  border: 1.5px solid rgb(var(--mood) / 55%);
  border-radius: 50%;
  animation: ripple 1.8s var(--ease) infinite;
}
.portrait[data-state="away"]::before {
  border: 2px dashed var(--text-3);
}
.portrait[data-state="away"] :is(img, canvas) {
  filter: grayscale(0.9);
}
@keyframes turn {
  to {
    transform: rotate(1turn);
  }
}
@keyframes ripple {
  from {
    transform: scale(0.86);
    opacity: 1;
  }
  to {
    transform: scale(1.18);
    opacity: 0;
  }
}
/* She stands on her orbit ring wherever she is large. --h is her height; the ring follows. */
.her {
  --h: 190px;
  position: relative;
  display: block;
  width: calc(var(--h) * 0.73);
  height: calc(var(--h) * 1.05);
  margin-inline: auto;
}
.her::before {
  content: "";
  position: absolute;
  inset: -12% -55% -6%;
  background: radial-gradient(closest-side, rgb(var(--mood) / var(--aura-a)), transparent);
  pointer-events: none;
}
.her :is(img, canvas) {
  position: relative;
  z-index: 1;
  display: block;
  width: 100%;
  height: var(--h);
  object-fit: contain;
  object-position: 50% 100%;
}
.orbit {
  position: absolute;
  bottom: 0;
  left: 50%;
  width: calc(var(--h) * 0.7);
  height: calc(var(--h) * 0.105);
  border: 1.5px solid rgb(var(--mood) / var(--ring-a));
  border-radius: 50%;
  background: radial-gradient(ellipse at center, rgb(var(--mood) / 30%), transparent 72%);
  box-shadow:
    0 0 18px rgb(var(--mood) / var(--glow-a)),
    inset 0 0 8px rgb(var(--mood) / var(--glow-a));
  transform: translateX(-50%);
}
.orbit::before {
  content: "";
  position: absolute;
  inset: 20% 15%;
  border: 1px solid rgb(var(--mood) / 40%);
  border-radius: 50%;
}

/* ----- Talk ----- */
.topbar {
  display: flex;
  align-items: center;
  gap: var(--s-1);
  min-height: 56px;
  padding: 4px 6px;
}
.topbar.scrolled {
  box-shadow: 0 1px 0 var(--line);
}
.who {
  display: flex;
  flex: 1;
  align-items: center;
  gap: var(--s-2);
  min-width: 0;
  min-height: 48px;
  padding: 0 8px 0 6px;
  border-radius: var(--r-m);
  text-align: left;
}
.who-words {
  min-width: 0;
}
.who-name {
  display: block;
  font-family: var(--font-display);
  font-weight: var(--w-title);
  line-height: var(--lh-tight);
}
.who-state {
  display: block;
  color: var(--text-2);
  font-size: var(--t-meta);
  line-height: 1.35;
}
.talk {
  overflow: hidden auto;
  scrollbar-width: none;
  padding: var(--s-2) var(--s-4) var(--s-3);
}
.thread {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: var(--s-5);
  min-height: 100%;
  max-width: 720px;
  margin: 0 auto;
}
.when {
  color: var(--text-3);
  font-size: var(--t-meta);
  text-align: center;
}
/* What the user said: a bubble. */
.me {
  align-self: flex-end;
  max-width: 84%;
  padding: 10px 16px;
  border-radius: var(--r-xl) var(--r-xl) 6px var(--r-xl);
  background: var(--mine);
  overflow-wrap: anywhere;
  text-wrap: wrap;
}
/* What she says: straight on the page, the whole width, so tables and code have room. */
.hers {
  min-width: 0;
}
/* Copy, read aloud, more: under her latest reply only. */
.reply-actions {
  display: flex;
  margin: 0 0 -8px -13px;
}
.reply-actions .icon-btn {
  color: var(--text-3);
}
.reply-actions .i {
  width: 1.25rem;
  height: 1.25rem;
}
/* She is working on it. What exactly is in the header, once. */
.pending {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 1.5em;
}
.pending i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: rgb(var(--mood));
  animation: breathe 1.2s ease-in-out infinite alternate;
}
.pending i:nth-child(2) {
  opacity: 0.65;
  animation-delay: 0.2s;
}
.pending i:nth-child(3) {
  opacity: 0.4;
  animation-delay: 0.4s;
}
@keyframes breathe {
  to {
    opacity: 0.25;
  }
}
.waiting {
  display: grid;
  justify-items: end;
}
.waiting .me {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px var(--field-line);
  color: var(--text-2);
}
.waiting-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-right: -12px;
  color: var(--text-2);
  font-size: var(--t-meta);
}
.link-btn {
  min-height: var(--tap);
  padding: 0 12px;
  border-radius: var(--r-m);
  color: var(--accent);
  font-size: var(--t-meta);
  font-weight: var(--w-strong);
}

/* First talk */
.first {
  display: grid;
  align-content: center;
  justify-items: center;
  gap: var(--s-6);
  min-height: 100%;
  max-width: 480px;
  margin: 0 auto;
  text-align: center;
}
.first .her {
  --h: clamp(108px, 100dvh - 594px, 270px);
}
.first h1,
.pair h1 {
  font-size: var(--t-page);
  letter-spacing: -0.01em;
}
.first-words {
  display: grid;
  gap: 6px;
}
.first-words p {
  color: var(--text-2);
  text-wrap: balance;
}
.ideas {
  width: 100%;
  text-align: left;
}
.first .about {
  margin: -16px 0 -8px;
}
@media (max-height: 700px) {
  .first {
    gap: var(--s-4);
  }
  .first .about {
    margin-block: -12px -8px;
  }
}

/* ----- Her replies, everywhere ----- */
.rich > * + * {
  margin-top: var(--s-3);
}
.rich h2,
.rich h3 {
  font-size: 1.0625em;
}
.rich * + h2,
.rich * + h3 {
  margin-top: var(--s-5);
}
.rich h2 + *,
.rich h3 + * {
  margin-top: 6px;
}
.rich ol {
  counter-reset: step;
}
.rich li {
  position: relative;
  padding-left: 1.5em;
}
.rich li + li {
  margin-top: 6px;
}
.rich ul > li::before {
  content: "";
  position: absolute;
  left: 0.35em;
  top: 0.62em;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
}
.rich ol > li::before {
  counter-increment: step;
  content: counter(step) ".";
  position: absolute;
  left: 0;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.rich a {
  color: var(--accent);
  text-underline-offset: 3px;
}
.rich :not(pre) > code {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--quiet);
  font-family: var(--font-code);
  font-size: 0.875em;
}
/* A table lies on the page like her words: hairlines, no box. When it is wider than the
   talk (large text, many columns) the script adds .is-stacked and each row becomes a block. */
.table-box {
  position: relative;
  overflow-x: auto;
  scrollbar-width: none;
}
.table-box table {
  width: 100%;
  border-collapse: collapse;
}
.table-box th,
.table-box td {
  padding: 9px 14px 9px 0;
  text-align: left;
  vertical-align: top;
}
.table-box :is(th, td):last-child {
  padding-right: 0;
}
.table-box th {
  padding-block: 0 6px;
  color: var(--text-3);
  font-size: var(--t-meta);
  font-weight: var(--w-body);
  white-space: nowrap;
}
.table-box td {
  border-top: 1px solid var(--line);
}
.table-box .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.is-stacked table,
.is-stacked tbody,
.is-stacked tr,
.is-stacked td {
  display: block;
}
.is-stacked thead {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.is-stacked tr {
  padding: 10px 0;
  border-top: 1px solid var(--line);
}
.is-stacked td {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0 12px;
  padding: 0;
  border: 0;
  text-align: left;
  white-space: normal;
}
.is-stacked td:first-child {
  font-weight: var(--w-strong);
}
.is-stacked td:not(:first-child)::before {
  content: attr(data-label);
  color: var(--text-3);
  font-weight: var(--w-body);
}
/* Text to take away is the one card in a reply. Long lines wrap; nothing hides at the side. */
.code-box {
  border-radius: var(--r-l);
  background: var(--surface);
}
.code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding-left: var(--s-4);
  color: var(--text-3);
  font-size: var(--t-meta);
}
.code-copy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 0 var(--s-4);
  border-radius: var(--r-l);
  color: var(--accent);
  font-weight: var(--w-strong);
}
.code-box pre {
  padding: 0 var(--s-4) 14px;
  font-family: var(--font-code);
  font-size: var(--t-small);
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
/* Something went wrong: one sentence, then what to do about it. */
.trouble .actions {
  margin-top: var(--s-3);
}

/* ----- Message box and strip ----- */
.foot {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  width: 100%;
  min-height: 0;
  max-width: 744px;
  margin: 0 auto;
  padding: var(--s-2) var(--s-3) max(var(--s-3), env(safe-area-inset-bottom, 0px));
}
.composer {
  display: flex;
  flex: none;
  align-items: flex-end;
  gap: var(--s-2);
}
.box {
  display: flex;
  flex: 1;
  align-items: flex-end;
  min-width: 0;
  min-height: calc(var(--tap) + 2px);
  border: 1px solid var(--field-line);
  border-radius: calc(var(--tap) / 2 + 1px);
  background: var(--field);
}
.box:focus-within {
  border-color: var(--accent);
}
.box .icon-btn {
  height: max(var(--tap), calc(1.5em + 22px));
}
.composer textarea {
  flex: 1;
  min-width: 0;
  min-height: calc(1.5em + 24px);
  max-height: 40dvh;
  padding: 12px 16px 12px 2px;
  border: 0;
  background: transparent;
  line-height: 1.5;
  resize: none;
  outline: none;
  scrollbar-width: none;
  field-sizing: content;
}
/* The one round button: microphone, send, stop. */
.round {
  display: grid;
  place-items: center;
  flex: none;
  width: clamp(var(--tap) + 2px, 1.5em + 24px, 64px);
  height: clamp(var(--tap) + 2px, 1.5em + 24px, 64px);
  padding: 0;
  border-radius: 50%;
  background: var(--accent-fill);
  color: var(--accent-ink);
}
.round[aria-disabled="true"] {
  background: var(--quiet);
  color: var(--text-3);
}
.round-hers {
  background: var(--hers-fill);
  color: var(--hers-ink);
}
/* At most one strip: what needs the user now, with one thing to do. */
.strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px var(--s-3);
  min-height: 0;
  overflow: hidden auto;
  scrollbar-width: none;
  padding: 6px 6px 6px 14px;
  border-radius: calc(var(--r-btn) + 6px);
  background: var(--surface);
}
.strip > div {
  flex: 1 1 7.5em;
  min-width: 0;
  padding: 4px 0;
  line-height: 1.35;
}
.strip b,
.strip .sub {
  display: block;
}
.strip .sub {
  font-size: var(--t-meta);
}
.strip > .i {
  color: var(--accent);
}
.strip-ask > .i,
.strip-care > .i {
  color: var(--warn);
}
.strip .btn {
  padding-inline: 16px;
}
/* The one that puts it away stays at the right, also when large letters move it to a line of its own. */
.strip > .icon-btn:last-child {
  margin-left: auto;
}
/* Listening: takes the whole foot, in her colour. */
.hearing {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-2);
  padding: var(--s-4) var(--s-3) var(--s-3);
  border-radius: var(--r-2xl) var(--r-2xl) 0 0;
  background: linear-gradient(var(--hers-soft), var(--hers-soft)) var(--bg);
  max-width: none;
}
.hearing > * {
  width: 100%;
  max-width: 720px;
  margin-inline: auto;
}
.hearing > div:first-child {
  padding: 0 var(--s-2) var(--s-1);
}
.hearing-words {
  font-size: var(--t-title);
  font-weight: var(--w-strong);
  line-height: 1.35;
}
.hearing-row {
  display: flex;
  align-items: center;
  gap: var(--s-3);
}
.wave {
  flex: 1;
  min-width: 0;
  height: 32px;
  fill: none;
  stroke: var(--hers);
  stroke-width: 3;
  stroke-linecap: round;
}
.hearing time {
  font-variant-numeric: tabular-nums;
}

/* ----- Sheets and pages ----- */
.sheet {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  width: 100%;
  max-width: 560px;
  max-height: calc(100dvh - 24px);
  margin: 0 auto;
  border-radius: var(--r-2xl) var(--r-2xl) 0 0;
  background: var(--surface);
  box-shadow: var(--lift);
}
.sheet-head {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: 8px 8px 0 var(--s-6);
}
.sheet-head h2 {
  flex: 1;
  min-width: 0;
  font-size: var(--t-title);
}
.sheet-body {
  overflow: hidden auto;
  scrollbar-width: none;
  padding: var(--s-2) var(--s-6) var(--s-4);
}
.sheet-foot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-6) max(var(--s-5), env(safe-area-inset-bottom, 0px));
}
.sheet-foot .btn {
  flex: 1 1 auto;
}
/* A full page: her page, settings. */
.sheet-full {
  height: 100dvh;
  max-width: none;
  max-height: none;
  border-radius: 0;
  background: radial-gradient(130% 50% at 50% -8%, var(--bg-hi), transparent) var(--bg);
}
.sheet-full .sheet-head {
  padding-top: 4px;
  padding-left: var(--s-5);
}
.sheet-full .sheet-body {
  padding-inline: var(--s-4);
}
.sheet-full .sheet-foot {
  padding-inline: var(--s-4);
}
.sheet-full :is(.sheet-body, .sheet-foot) > * {
  max-width: 560px;
  margin-inline: auto;
}

/* ----- The question ----- */
/* The same order on phone, companion and workbench: what, what it touches, can it be undone,
   is anything sent, exactly what will run, then the answers. The answers stay at the foot.
   "Don't allow" always works. "Allow once" works only after the end of the command has been
   on the screen; until then a line above the answers leads there. */
.ask {
  position: relative;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-height: 0;
}
.ask-top {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: 12px 8px 0 var(--s-6);
}
.ask-top .portrait {
  margin-left: 0;
}
.ask-top p {
  flex: 1;
  min-width: 0;
  color: var(--warn);
  font-weight: var(--w-strong);
  line-height: var(--lh-tight);
}
.ask[data-scrolled="yes"] .ask-top {
  box-shadow: 0 1px 0 var(--line-strong);
}
.ask-body {
  overflow: hidden auto;
  scrollbar-width: none;
  padding: var(--s-3) var(--s-6) var(--s-4);
}
.ask-body h2 {
  margin: 2px 0 var(--s-4);
  font-size: var(--t-title);
  line-height: 1.3;
}
.facts {
  display: grid;
  gap: var(--s-3);
}
.facts > div {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: var(--s-3);
  line-height: 1.4;
}
.facts .i {
  grid-row: 1 / 3;
  margin-top: 2px;
  color: var(--text-2);
}
.facts dt {
  color: var(--text-2);
  font-size: var(--t-meta);
}
.facts dd {
  overflow-wrap: anywhere;
}
.facts .is-ok .i {
  color: var(--ok);
}
.facts .is-care :is(.i, dd) {
  color: var(--warn);
}
.facts .is-final :is(.i, dd) {
  color: var(--danger);
}
.exact {
  margin-top: var(--s-4);
}
.exact-label {
  display: block;
  margin-bottom: 6px;
  color: var(--text-2);
  font-size: var(--t-meta);
}
/* The command is never cut: it wraps, and the question scrolls around it. */
.exact pre {
  padding: 12px 14px;
  border-radius: var(--r-m);
  background: var(--field);
  font-family: var(--font-code);
  font-size: var(--t-small);
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
/* Each word stays whole. Without this a line can end in "--" and the next one start with
   "exclude", which reads like something else. */
.exact .word {
  display: inline-block;
  max-width: 100%;
}
.ask-foot {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--s-3);
  padding: var(--s-1) var(--s-6) max(var(--s-4), env(safe-area-inset-bottom, 0px));
}
.ask-foot .wide {
  grid-column: 1 / -1;
}
.ask-foot > .meta {
  text-align: center;
}
.ask-more {
  display: none;
  grid-column: 1 / -1;
  min-height: 44px;
  margin-bottom: calc(var(--s-3) * -1);
  color: var(--accent);
  font-size: var(--t-small);
  font-weight: var(--w-strong);
}
.ask[data-read="no"] .ask-more {
  display: block;
}
.ask-more .i {
  margin: 0 6px -3px 0;
}
.ask[data-read="no"] .ask-foot {
  padding-top: 0;
  box-shadow: 0 -1px 0 var(--line-strong);
}
.ask[data-read="no"] .ask-foot > .meta {
  display: none;
}

/* ----- Lists ----- */
.group + .group {
  margin-top: var(--s-5);
}
.group > h3 {
  margin: 0 0 6px 16px;
  color: var(--text-2);
  font-size: var(--t-meta);
  font-weight: var(--w-body);
}
.rows {
  border-radius: var(--r-l);
  background: var(--surface);
}
.row {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  width: 100%;
  min-height: 52px;
  padding: 7px 14px 7px 16px;
  border-radius: var(--r-l);
  text-align: left;
}
/* A line between two rows that are there: none above the first one that is shown. */
.rows > li + li {
  position: relative;
}
.rows > li:not([hidden]) ~ li::before {
  content: "";
  position: absolute;
  top: 0;
  left: 16px;
  right: 16px;
  height: 1px;
  background: var(--line);
}
.row > .i:first-child {
  color: var(--accent);
}
.row.tone-danger > .i:first-child {
  color: var(--danger);
}
.rows > li:has(.row > .i:first-child) + li::before {
  left: calc(16px + 1.25rem + var(--s-3));
}
.row-words {
  flex: 1;
  min-width: 0;
  line-height: 1.35;
}
.row-words .sub {
  display: block;
  margin-top: 1px;
}
.row-value {
  color: var(--text-2);
  font-size: var(--t-small);
}
.row > .i-s:last-child {
  color: var(--text-3);
}
.about {
  text-align: center;
}
.about .link-btn,
.about .meta {
  color: var(--text-2);
}

/* Her page */
.her-page {
  display: grid;
  align-content: center;
  gap: var(--s-6);
  min-height: 100%;
}
.her-page .her {
  --h: clamp(150px, 100dvh - 446px, 440px);
}
.her-name {
  margin-top: var(--s-4);
  text-align: center;
}
.her-name h2 {
  font-size: var(--t-page);
}
.her-name p {
  color: var(--text-2);
}

/* ----- Pairing ----- */
.pair {
  display: grid;
  align-content: safe center;
  gap: var(--s-6);
  height: 100dvh;
  overflow: hidden auto;
  scrollbar-width: none;
  padding: var(--s-5) var(--s-6) var(--s-2);
}
.pair > * {
  width: 100%;
  max-width: 400px;
  margin-inline: auto;
}
.pair .her {
  --h: clamp(84px, 100dvh - 650px, 230px);
  width: calc(var(--h) * 0.73);
}
@media (max-height: 700px) {
  .pair {
    gap: var(--s-4);
    padding-top: var(--s-3);
  }
}
.pair h1 {
  text-align: center;
}
.steps {
  display: grid;
  gap: 10px;
}
.steps li {
  display: grid;
  grid-template-columns: 1.75rem minmax(0, 1fr);
  gap: var(--s-3);
}
.steps li > span {
  display: grid;
  place-items: center;
  width: 1.75rem;
  height: 1.75rem;
  margin-top: -2px;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--t-small);
  font-weight: var(--w-strong);
}
.form {
  display: grid;
  gap: var(--s-4);
}
.form label > span:first-child {
  display: block;
  margin-bottom: 6px;
  color: var(--text-2);
  font-size: var(--t-small);
}
/* One real field, drawn as six boxes: pasting, one-time codes and screen readers work. */
.code {
  position: relative;
  display: grid;
  grid-template-columns: repeat(3, 1fr) 4px repeat(3, 1fr);
  gap: 7px;
}
.code input {
  position: absolute;
  inset: 0;
  z-index: 1;
  width: 100%;
  border: 0;
  background: transparent;
  color: transparent;
  caret-color: transparent;
  letter-spacing: 1.2em;
  outline: none;
}
.code i {
  display: grid;
  place-items: center;
  height: max(58px, 1.6em);
  border: 1px solid var(--field-line);
  border-radius: var(--r-m);
  background: var(--field);
  font-size: 1.5rem;
  font-style: normal;
  font-variant-numeric: tabular-nums;
  font-weight: var(--w-strong);
  line-height: 1;
}
.code i:nth-of-type(4) {
  grid-column: 5;
}
.code input:focus ~ .next {
  border: 2px solid var(--accent);
}

.track > li {
  position: relative;
  padding: 0 0 14px calc(1.5rem + 12px);
}
.track > li:last-child {
  padding-bottom: 0;
}
.track > li::before {
  content: "";
  position: absolute;
  left: calc(0.75rem - 1px);
  top: calc(1.5rem + 3px);
  bottom: 3px;
  width: 2px;
  border-radius: 1px;
  background: var(--line-strong);
}
.track > li:last-child::before {
  display: none;
}
.track .mark {
  position: absolute;
  left: 0;
  top: 0;
  display: grid;
  place-items: center;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 50%;
  color: var(--ok);
}
.track .now .mark {
  background: var(--warn-soft);
  color: var(--warn);
}
.track .busy .mark {
  background: var(--accent-soft);
  color: var(--accent);
}
.track .later .mark::after {
  content: "";
  width: 9px;
  height: 9px;
  border: 2px solid var(--text-3);
  border-radius: 50%;
}
.track b {
  display: block;
  line-height: 1.5;
}
.track .later b {
  color: var(--text-2);
  font-weight: var(--w-body);
}
`;
