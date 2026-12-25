/** The views of the station's page itself, and how they give way on wide, low and still screens. */
export const STATION_VIEWS_STYLE = String.raw`
/* ----- This page: its frame ----- */
/* Before anyone has signed in: the way in, and what stands in it. */
.gate {
  display: flex;
  flex-direction: column;
  height: 100dvh;
}
.gate .pair {
  flex: 1;
  height: auto;
  min-height: 0;
}
.gate > .strip {
  flex: none;
  margin: max(var(--s-2), env(safe-area-inset-top, 0px)) var(--s-3) 0;
}
.gate section {
  display: grid;
  gap: var(--s-5);
}
.gate .lead {
  color: var(--text-2);
  text-align: center;
  text-wrap: balance;
}
.gate .about .link-btn {
  margin-top: -4px;
}
.sky {
  background:
    var(--stars),
    radial-gradient(130% 55% at 50% -12%, var(--bg-hi), transparent) var(--bg);
}
.app {
  position: relative;
  display: grid;
  /* The header is as high as its words. What does not fit is taken from the lines above
     the message box, which scroll then, and never from the box itself. */
  grid-template: min-content minmax(0, 1fr) auto / minmax(0, 1fr);
  container-type: size;
  height: 100dvh;
  padding-top: env(safe-area-inset-top, 0px);
}
.app > .talk {
  position: relative;
}
.app > :is(.foot, .hearing) {
  grid-area: 3 / 1;
}
/* Laid over the message box, which stays below it while a finger holds the button there. */
.app > .hearing {
  z-index: 1;
  align-self: end;
}
.app.sky .topbar {
  box-shadow: none;
}
.note {
  color: var(--text-2);
  font-size: var(--t-small);
}
.note:empty,
.problem:empty {
  display: none;
}
.problem {
  color: var(--danger);
  font-size: var(--t-small);
  font-weight: var(--w-strong);
}
.fill {
  flex: 1;
}
.who {
  color: inherit;
}
.who-state > :empty {
  display: none;
}
/* A place she stands in: the one drawing or picture of her moves between them. */
.her-slot {
  display: contents;
}
.her canvas {
  aspect-ratio: 1;
}
.her[data-drawn="yes"],
.pair .her[data-drawn="yes"] {
  width: min(var(--h), 100%);
}
.her-page {
  grid-template-columns: minmax(0, 1fr);
}
.tone-ask {
  color: var(--warn);
}

/* ----- This page: talk ----- */
.thread:empty {
  display: none;
}
.app > .talk {
  display: flex;
  flex-direction: column;
}
.talk > .thread {
  flex: none;
  width: 100%;
  min-height: 0;
}
/* What is said lies at the bottom, above the message box. */
.talk::before {
  content: "";
  margin-top: auto;
}
/* She is as large as the room the words leave, also when a strip takes some of it. */
@supports (height: 1cqh) {
  .app > .talk {
    container-type: size;
  }
  .first .her {
    --h: clamp(108px, 100cqh - 468px, 270px);
  }
}
.outbox {
  flex: none;
  margin-top: var(--s-5);
}
.outbox .thread {
  min-height: 0;
}
.talk > .first {
  flex: 1 0 auto;
  width: 100%;
  min-height: 0;
}
.outbox-foot {
  display: flex;
  justify-content: flex-end;
  width: 100%;
  max-width: 720px;
  margin: 0 auto;
}
.outbox-foot .link-btn {
  margin-right: -12px;
}
.me .from {
  display: block;
  color: var(--text-2);
  font-size: var(--t-meta);
}
.rich p,
.me {
  white-space: pre-line;
}
.rich {
  overflow-wrap: anywhere;
}
.rich li > :is(ul, ol) {
  margin-top: 6px;
}
.rich blockquote {
  margin: 0;
  padding-left: var(--s-3);
  border-left: 2px solid var(--line-strong);
  color: var(--text-2);
}
/* Signs in a link's words that turn the reading direction end with it, and never reach the
   host that says where it leads. */
.rich a,
.rich .to {
  unicode-bidi: isolate;
}
.rich .to {
  color: var(--text-3);
  font-size: var(--t-meta);
}
.code-box .word {
  display: inline-block;
  max-width: 100%;
}
.trouble {
  color: var(--text-2);
}
.trouble p {
  overflow-wrap: anywhere;
}
/* She spoke first: a reminder came due, a job finished. */
.told {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0 var(--s-3);
}
.told > .i {
  margin-top: 2px;
  color: var(--hers);
}
.jump {
  position: absolute;
  bottom: 100%;
  left: 50%;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  margin-bottom: var(--s-1);
  padding: 0 var(--s-4);
  border-radius: var(--r-full);
  background: var(--surface-2);
  box-shadow: var(--lift-small);
  font-size: var(--t-small);
  font-weight: var(--w-strong);
  white-space: nowrap;
  transform: translateX(-50%);
}
.foot {
  position: relative;
}
.box textarea:first-child {
  padding-left: 18px;
}
/* Held to talk: no text selected, no menu of the phone, no scrolling under the finger. */
.voice-hold {
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  touch-action: none;
}
.wave path {
  transform-box: fill-box;
  transform-origin: center;
}

/* ----- This page: sheets ----- */
dialog.sheet {
  position: fixed;
  inset: auto 0 0;
  padding: 0;
  border: 0;
  color: inherit;
}
dialog.sheet:not([open]) {
  display: none;
}
dialog.sheet::backdrop {
  background: var(--scrim);
}
dialog.sheet-full {
  inset: 0;
  width: 100%;
  padding-top: env(safe-area-inset-top, 0px);
}
dialog.sheet[open]:not(.sheet-full) {
  animation: rise var(--calm) var(--ease);
}
@keyframes rise {
  from {
    transform: translateY(24px);
    opacity: 0;
  }
}
.sheet-head h2:focus,
.ask-body h2:focus {
  outline: none;
}
.sheet-body > * + .group,
.sheet-body > .group + * {
  margin-top: var(--s-5);
}
.sheet-body > * + :is(p, .actions, ul, ol, form, section, details) {
  margin-top: var(--s-3);
}
.sheet-foot:empty,
.sheet-foot:not(:has(> :not([hidden]))) {
  padding-top: 0;
}
.rows .note {
  padding: 0 16px 10px 48px;
}
.rows .advanced .note {
  padding: 0;
}
.fold > summary {
  cursor: pointer;
  list-style: none;
}
.fold > summary::-webkit-details-marker {
  display: none;
}
.fold > summary .i:last-child {
  transition: transform var(--fast);
}
.fold[open] > summary .i:last-child {
  transform: rotate(90deg);
}
.fold-small > summary {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 44px;
  color: var(--text-2);
  font-size: var(--t-small);
}
.advanced {
  display: grid;
  gap: var(--s-5);
  padding: var(--s-2) 16px var(--s-4);
}
.advanced h4 {
  margin-bottom: 6px;
  font-size: var(--t-body);
}
.advanced > section > * + * {
  margin-top: var(--s-2);
}
.input-code,
.output {
  font-family: var(--font-code);
  font-size: var(--t-small);
}
/* A program's own words, whole: they wrap, and the sheet scrolls around them. */
.output {
  padding: 12px 14px;
  border-radius: var(--r-m);
  background: var(--field);
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  direction: ltr;
  unicode-bidi: isolate;
}
.output + .output {
  margin-top: var(--s-2);
}
.choice-form {
  display: grid;
  gap: var(--s-2);
}
.watch-code {
  font-size: var(--t-title);
  letter-spacing: 0.3em;
}
.watch-row {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: 8px 16px;
}
.steer {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.steer .input {
  flex: 1 1 9em;
  width: auto;
  min-width: 0;
}
.sheet .btn-danger {
  margin-inline: -8px;
}
/* A sheet without buttons of its own ends clear of the home bar. */
.sheet-body:nth-last-child(2):has(+ div:empty) {
  padding-bottom: max(var(--s-6), env(safe-area-inset-bottom, 0px));
}
.trace-list li {
  padding: var(--s-3) 0;
  border-top: 1px solid var(--line);
  font-size: var(--t-small);
  overflow-wrap: anywhere;
}
.exact pre {
  direction: ltr;
  unicode-bidi: isolate;
}
.exact + .note,
.ask-warnings {
  margin-top: var(--s-3);
  color: var(--warn);
  font-size: var(--t-small);
}
.ask-reason {
  margin-top: var(--s-3);
  font-size: var(--t-small);
}
.her-words {
  margin-top: var(--s-4);
  color: var(--text-2);
  font-size: var(--t-small);
}
.ask-foot > .ask-note {
  text-align: center;
}
.ask-foot > .ask-note:empty {
  display: none;
}
.ask-top.no-later {
  padding-block: 20px 4px;
}
.many {
  font-weight: var(--w-body);
  white-space: nowrap;
}
.ask-asked {
  overflow-wrap: anywhere;
}
.ask-why {
  margin: 4px 0 var(--s-4);
}
.camera-ask + .camera-ask {
  margin-top: var(--s-6);
}
.camera-ask .actions {
  margin-top: var(--s-4);
}
.camera-ask .note {
  margin-top: var(--s-3);
}
.ask-sheet {
  grid-template-rows: minmax(0, 1fr);
}
.ask-sheet .asks {
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  min-height: 0;
}
/* What can be done with the task above belongs to it. */
#pinned:not([hidden]) + #mission-inbox:has(> #inbox-now[hidden]) {
  margin-top: var(--s-3);
}
.task:not([hidden]) ~ .task,
.task > :is(#inbox-verified-box, #inbox-more-box) {
  margin-top: var(--s-6);
}
.task > * + * {
  margin-top: var(--s-2);
}
.task h3 {
  font-size: var(--t-body);
}
.task .track {
  margin-top: var(--s-4);
}
.task .actions {
  margin-top: var(--s-3);
}
.track .sub {
  display: block;
  overflow-wrap: anywhere;
}
.track .bad .mark {
  background: var(--danger-soft);
  color: var(--danger);
}
.turn + .turn {
  margin-top: var(--s-4);
}
.turn .meta {
  display: block;
}
.turn p {
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.card {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-4);
  border-radius: var(--r-l);
  background: var(--surface);
}
.beside .ask-top :is(.portrait, .btn) {
  display: none;
}
.sheet-full .sheet-foot {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.sheet-full .sheet-foot > * {
  width: 100%;
}
.sheet:not(.sheet-full) .rows,
.beside .rows {
  background: var(--quiet);
}
.sheet:not(.sheet-full) .rows {
  background: var(--field);
}
.beside .rows {
  background: var(--surface);
}

/* ----- This page: her on the desk ----- */
.ar-overlay {
  position: fixed;
  inset: 0;
  width: 100%;
  max-width: none;
  height: 100%;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: var(--bg);
  color: inherit;
}
.ar-video,
.ar-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.ar-canvas {
  touch-action: none;
}
.ar-overlay:not([data-camera="live"]) .ar-video {
  visibility: hidden;
}
.ar-top,
.ar-foot {
  position: absolute;
  inset-inline: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding: max(var(--s-3), env(safe-area-inset-top, 0px)) var(--s-3) var(--s-3);
  pointer-events: none;
}
.ar-foot {
  bottom: 0;
  flex-wrap: wrap;
  justify-content: center;
  padding-block: var(--s-3) max(var(--s-3), env(safe-area-inset-bottom, 0px));
}
.ar-overlay :is(.ar-words, .btn, .icon-btn) {
  background: var(--glass);
  color: var(--text);
  pointer-events: auto;
}
.ar-words {
  padding: 8px 14px;
  border-radius: var(--r-m);
  font-size: var(--t-small);
}

/* ----- Wide, low and still ----- */
/* From 900 px the tasks and her question stand beside the talk. */
@media (min-width: 900px) {
  .app-wide {
    grid-template-columns: minmax(0, 1fr) 380px;
  }
  .app-wide .topbar {
    grid-column: 1 / -1;
  }
  .app-wide .beside {
    grid-area: 2 / 2 / 4 / 3;
    display: grid;
    align-content: start;
    gap: var(--s-5);
    overflow: auto;
    scrollbar-width: none;
    padding: var(--s-4) var(--s-4) var(--s-4) 0;
  }
  .app-wide .beside .ask {
    border-radius: var(--r-l);
    background: var(--surface);
  }
}
/* A phone held sideways: she steps aside, words and answers get the height. */
@media (max-height: 480px) and (min-width: 560px) {
  .topbar {
    min-height: 52px;
    padding-block: 2px;
  }
  .foot {
    padding-block: var(--s-1) max(var(--s-2), env(safe-area-inset-bottom, 0px));
  }
  .strip .sub {
    display: none;
  }
  .hearing {
    padding-top: var(--s-2);
  }
  .first {
    grid-template-columns: auto minmax(0, 1fr);
    gap: 4px var(--s-8);
    max-width: 720px;
    text-align: left;
  }
  .first .her {
    --h: min(100dvh - 160px, 230px);
    grid-row: 1 / 3;
    align-self: center;
  }
  .first-words {
    align-self: end;
    gap: 0;
  }
  .first h1 {
    font-size: var(--t-title);
  }
  .first .ideas {
    align-self: start;
    margin-top: var(--s-2);
  }
  .first :is(.ideas li:nth-child(n + 4), .about) {
    display: none;
  }
  .first .row {
    min-height: 48px;
  }
  .sheet:not(.sheet-full) {
    max-width: 720px;
    max-height: calc(100dvh - 8px);
  }
  .sheet .facts {
    grid-template-columns: repeat(3, auto);
  }
  .sheet .exact {
    margin-top: var(--s-3);
  }
  .ask-top {
    padding-top: 4px;
  }
  .ask-foot > .meta {
    display: none;
  }
  .her-page {
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--s-3) var(--s-10);
  }
  .her-page .her {
    --h: min(100dvh - 210px, 300px);
    grid-row: 1 / 3;
  }
  .her-page > :nth-child(2) {
    align-self: end;
  }
  .her-page .rows {
    align-self: start;
  }
  .her-name {
    margin-top: 0;
    text-align: left;
  }
  .pair {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    align-items: start;
    gap: var(--s-4) var(--s-8);
  }
  .pair .her {
    display: none;
  }
  .pair h1,
  .pair .about {
    grid-column: 1 / -1;
    max-width: none;
  }
}
@media (max-width: 380px) {
  .hearing-row .btn {
    padding-inline: 14px;
  }
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
}
@media (forced-colors: active) {
  .btn,
  .me,
  .rows,
  .sheet,
  .code-box,
  .strip,
  .round,
  .switch span {
    border: 1px solid;
  }
}
@media (max-height: 480px) and (min-width: 560px) {
  .gate section {
    grid-column: 1 / -1;
    max-width: 480px;
  }
}
/* No room for more than the words: the keyboard up, or large letters on a small phone. */
@media (max-height: 380px) {
  .strip .sub {
    display: none;
  }
}
@container (max-height: 20rem) {
  .strip .sub {
    display: none;
  }
}
`;
