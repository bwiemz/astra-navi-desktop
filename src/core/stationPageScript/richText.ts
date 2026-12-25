/** Her replies as headings, lists, tables, code and links, made of text nodes only. */
export const STATION_SCRIPT_RICH_TEXT = String.raw`  // ----- her words: only ever placed as text -----
  // A reply is cut into blocks, and each block becomes one element. While she writes, only
  // the blocks that changed are made again, so a long reply does not cost more with every
  // word, and text someone is selecting further up stays where it is.
  var FENCE = new RegExp("^\\s{0,3}(" + TICK + "{3,}|~{3,})\\s*([^" + TICK + "]*)$");
  var HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
  var RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
  var ITEM = /^(\s*)(?:([-*+•])|(\d{1,3})[.)])\s+(.*)$/;
  var QUOTE = /^\s{0,3}(?:>\s?)+(.*)$/;
  var CELL_RULE = /^:?-+:?$/;

  function cellsOf(line) {
    var inside = line.trim().replace(/^\|/, "");
    var cells = [], cell = "", i = 0;
    while (i < inside.length) {
      if (inside[i] === "\\" && inside[i + 1] === "|") { cell += "|"; i += 2; continue; }
      if (inside[i] === "|") { cells.push(cell.trim()); cell = ""; } else cell += inside[i];
      i += 1;
    }
    if (cell.trim() !== "" || inside[inside.length - 1] !== "|") cells.push(cell.trim());
    return cells;
  }

  function startsTable(lines, n) {
    if (lines[n].indexOf("|") === -1 || n + 1 >= lines.length || lines[n + 1].indexOf("-") === -1) return null;
    var rule = cellsOf(lines[n + 1]);
    if (!rule.every(function (cell) { return CELL_RULE.test(cell); })) return null;
    return cellsOf(lines[n]).length === rule.length ? rule : null;
  }

  function startsBlock(lines, n) {
    var line = lines[n];
    return line.trim() === "" || FENCE.test(line) || HEADING.test(line) || RULE.test(line) ||
      ITEM.test(line) || QUOTE.test(line) || startsTable(lines, n) !== null;
  }

  function blocksOf(text) {
    var lines = text.replace(/\r\n?|\u2028|\u2029/g, "\n").split("\n");
    var blocks = [];
    var n = 0;
    while (n < lines.length) {
      var from = n;
      var line = lines[n];
      var block = null;
      var fence = FENCE.exec(line);
      var heading = fence ? null : HEADING.exec(line);
      var rule = null;
      if (line.trim() === "" || (!fence && RULE.test(line))) {
        n += 1;
        continue;
      }
      if (fence) {
        var code = [];
        for (n += 1; n < lines.length; n += 1) {
          var end = FENCE.exec(lines[n]);
          if (end && end[2] === "" && end[1][0] === fence[1][0] && end[1].length >= fence[1].length) break;
          code.push(lines[n]);
        }
        n += 1;
        block = { kind: "code", label: fence[2].trim().split(/\s+/)[0], text: code.join("\n") };
      } else if (heading) {
        n += 1;
        block = { kind: heading[1].length < 3 ? "h2" : "h3", text: heading[2].trim().replace(/\s#+$/, "") };
      } else if ((rule = startsTable(lines, n))) {
        var rows = [];
        for (n += 2; n < lines.length && lines[n].trim() !== "" && lines[n].indexOf("|") !== -1; n += 1) {
          rows.push(cellsOf(lines[n]));
        }
        block = { kind: "table", head: cellsOf(line), rule: rule, rows: rows };
      } else if (ITEM.test(line)) {
        var items = [];
        while (n < lines.length) {
          var item = ITEM.exec(lines[n]);
          var next = lines[n + 1] || "";
          if (item && !RULE.test(lines[n])) {
            items.push({ deep: item[1].replace(/\t/g, "    ").length, number: item[3] || "", text: item[4] });
          } else if (lines[n].trim() === "") {
            // One blank line between items, or before what still belongs to one, ends nothing.
            if (!ITEM.test(next) && !/^\s{2,}\S/.test(next)) break;
          } else if (/^\s{2,}\S/.test(lines[n]) || !startsBlock(lines, n)) {
            items[items.length - 1].text += "\n" + lines[n].trim();
          } else {
            break;
          }
          n += 1;
        }
        block = { kind: "list", items: items };
      } else if (QUOTE.test(line)) {
        var said = [];
        while (n < lines.length && QUOTE.test(lines[n])) { said.push(QUOTE.exec(lines[n])[1]); n += 1; }
        block = { kind: "blockquote", text: said.join("\n") };
      } else {
        var para = [line];
        for (n += 1; n < lines.length && !startsBlock(lines, n); n += 1) para.push(lines[n]);
        block = { kind: "p", text: para.join("\n") };
      }
      block.source = lines.slice(from, n).join("\n");
      blocks.push(block);
    }
    return blocks;
  }

  // The words of a command stay whole at the end of a line, or "--" and "exclude" would
  // read like two things. What is copied is the same text.
  function wordsInto(element, text) {
    text.split(/(\s+)/).forEach(function (word) {
      if (word === "") return;
      if (/[-\/]/.test(word) && word.length < 200) element.appendChild(piece("span", "word", word));
      else element.appendChild(document.createTextNode(word));
    });
  }

  function linkInto(element, address, words) {
    var to = null;
    try { to = new URL(address); } catch (e) { return false; }
    if (to.protocol !== "https:" && to.protocol !== "http:") return false;
    var made = document.createElement("a");
    made.setAttribute("href", to.href);
    made.setAttribute("target", "_blank");
    made.setAttribute("rel", "noopener noreferrer");
    var named = Boolean(words) && words !== address;
    if (named) inlineInto(made, words, 5); else made.textContent = address;
    element.appendChild(made);
    // Where it really leads: her words for it may say something else, and so may an address
    // with a name in front of an @ or with a letter that only looks like the usual one.
    if (named || address.toLowerCase().indexOf(to.protocol + "//" + to.host) !== 0) {
      element.appendChild(document.createTextNode(" "));
      element.appendChild(piece("span", "to", "(" + to.host + ")"));
    }
    // The app's window opens nothing but her page.
    made.addEventListener("click", function (event) {
      if (!inApp) return;
      if (event && event.preventDefault) event.preventDefault();
      copyText(to.href, function (copied) {
        tell(copied ? "Link copied. Open it in your browser." : to.href);
      });
    });
    return true;
  }

  // Without a look-behind, which a Safari before 16.4 refuses the whole page for.
  function withoutEnd(text, signs) {
    var end = text.length;
    while (end > 0 && signs.indexOf(text[end - 1]) !== -1) end -= 1;
    return text.slice(0, end);
  }

  // [words](address): the address ends at the bracket that closes it.
  function linkAt(text, i) {
    var close = text.indexOf("](", i + 1);
    if (close < 0 || close - i > 400) return null;
    var words = text.slice(i + 1, close);
    var deep = 0;
    for (var j = close + 2; j < text.length && j - close < 2100; j += 1) {
      if (text[j] === "\n") return null;
      if (text[j] === "(") deep += 1;
      if (text[j] === ")") {
        if (deep === 0) {
          var address = text.slice(close + 2, j).trim().split(/\s+/)[0] || "";
          return { words: words, address: address.replace(/^<|>$/g, ""), end: j + 1 };
        }
        deep -= 1;
      }
    }
    return null;
  }

  var ADDRESS = /^https?:\/\/[^\s<>"'|]+/i;
  var WORD_SIGN = /[A-Za-z0-9]/;

  // Bold, italic, code and links; everything else is the text it is.
  function inlineInto(element, text, depth) {
    var plain = "";
    function flush() {
      if (plain) { element.appendChild(document.createTextNode(plain)); plain = ""; }
    }
    function styled(tag, words) {
      flush();
      var made = document.createElement(tag);
      inlineInto(made, words, depth + 1);
      element.appendChild(made);
    }
    var i = 0;
    while (i < text.length) {
      var sign = text[i];
      if (sign === "\\" && /[\\*_\[\]()#|~>+.!-]/.test(text[i + 1] || "") ) {
        plain += text[i + 1];
        i += 2;
        continue;
      }
      if (sign === TICK) {
        var ticks = 1;
        while (text[i + ticks] === TICK) ticks += 1;
        var fence = text.substr(i, ticks);
        var stop = text.indexOf(fence, i + ticks);
        if (stop > i + ticks) {
          flush();
          element.appendChild(piece("code", "", text.slice(i + ticks, stop).replace(/^ (.+) $/, "$1")));
          i = stop + ticks;
          continue;
        }
      }
      if (sign === "*" && depth < 6) {
        if (text[i + 1] === "*") {
          var bold = text.indexOf("**", i + 2);
          if (bold > i + 2 && !/\s/.test(text[i + 2])) {
            styled("strong", text.slice(i + 2, bold));
            i = bold + 2;
            continue;
          }
        } else if (!/[\s*]/.test(text[i + 1] || " ") && !WORD_SIGN.test(text[i - 1] || "")) {
          var slant = text.indexOf("*", i + 1);
          if (slant > i + 1 && text[slant + 1] !== "*" && !/\s/.test(text[slant - 1]) &&
              !WORD_SIGN.test(text[slant + 1] || "") && text.slice(i, slant).indexOf("\n") === -1) {
            styled("em", text.slice(i + 1, slant));
            i = slant + 1;
            continue;
          }
        }
      }
      if (depth < 5 && (sign === "[" || (sign === "!" && text[i + 1] === "["))) {
        // A picture is never fetched: it stands there as a link to it.
        var found = linkAt(text, sign === "!" ? i + 1 : i);
        if (found) {
          flush();
          if (linkInto(element, found.address, found.words)) { i = found.end; continue; }
        }
      }
      if (depth < 5 && (sign === "h" || sign === "H") && !WORD_SIGN.test(text[i - 1] || "")) {
        var bare = ADDRESS.exec(text.slice(i, i + 2100));
        if (bare) {
          var address = withoutEnd(bare[0], ".,;:!?*");
          if (address.indexOf("(") === -1) address = withoutEnd(address, ")");
          flush();
          if (linkInto(element, address, "")) { i += address.length; continue; }
        }
      }
      plain += sign;
      i += 1;
    }
    flush();
  }

  function listInto(items, at, deep) {
    var first = items[at];
    var list = document.createElement(first.number ? "ol" : "ul");
    if (first.number && first.number !== "1") {
      list.style.counterReset = "step " + (Number(first.number) - 1);
    }
    var last = null;
    while (at < items.length && items[at].deep >= deep) {
      if (last && items[at].deep > deep + 1) {
        var inner = listInto(items, at, items[at].deep);
        last.appendChild(inner.list);
        at = inner.at;
        continue;
      }
      // Bullets after numbers on the same level are a list of their own.
      if (Boolean(items[at].number) !== Boolean(first.number)) break;
      last = document.createElement("li");
      inlineInto(last, items[at].text, 0);
      list.appendChild(last);
      at += 1;
    }
    return { list: list, at: at };
  }

  var NUMBER_CELL = /^[-+~<>€$£\s]*\d[\d.,\s]*(?:%|€|\$|£|[A-Za-z°]{1,3})?$/;
  function isNumber(cell) { return cell.length < 24 && NUMBER_CELL.test(cell); }

  function tableElement(block) {
    var box = document.createElement("div");
    box.className = "table-box";
    box.setAttribute("tabindex", "0");
    var table = document.createElement("table");
    var toRight = block.head.map(function (name, column) {
      return /[^:]:$/.test(block.rule[column]) || (column > 0 && block.rows.length > 0 &&
        block.rows.every(function (row) { return !row[column] || isNumber(row[column]); }));
    });
    function rowOf(cells, tag) {
      var row = document.createElement("tr");
      block.head.forEach(function (name, column) {
        var cell = document.createElement(tag);
        if (toRight[column]) cell.className = "num";
        if (tag === "th") cell.setAttribute("scope", "col");
        else if (column > 0) cell.dataset.label = name.replace(/[*_]/g, "");
        inlineInto(cell, cells[column] || "", 0);
        row.appendChild(cell);
      });
      return row;
    }
    var head = document.createElement("thead");
    head.appendChild(rowOf(block.head, "th"));
    table.appendChild(head);
    var rows = document.createElement("tbody");
    block.rows.forEach(function (cells) { rows.appendChild(rowOf(cells, "td")); });
    table.appendChild(rows);
    box.appendChild(table);
    return box;
  }

  // A table wider than the talk (many columns, large letters) becomes a block for each row.
  function fitTable(box) {
    box.classList.remove("is-stacked");
    if (box.scrollWidth > box.clientWidth + 1) box.classList.add("is-stacked");
  }
  var tableWatch = typeof window.ResizeObserver === "function"
    ? new window.ResizeObserver(function (seen) { seen.forEach(function (one) { fitTable(one.target); }); })
    : null;

  var SHELLS = ["bash", "sh", "shell", "zsh", "console", "terminal", "powershell", "ps1", "cmd", "bat"];

  function codeElement(block) {
    var shell = SHELLS.indexOf(block.label.toLowerCase()) !== -1;
    var box = document.createElement("div");
    box.className = "code-box";
    var head = document.createElement("div");
    head.className = "code-head";
    head.appendChild(piece("span", "", shell ? "Terminal" : block.label || "Code"));
    var copy = document.createElement("button");
    copy.type = "button";
    copy.className = "code-copy";
    copy.appendChild(icon("copy", "i-s"));
    var words = piece("span", "", "Copy");
    copy.appendChild(words);
    copy.addEventListener("click", function () {
      copyText(block.text, function (copied) {
        words.textContent = copied ? "Copied" : "Could not copy";
        tell(words.textContent);
        setTimeout(function () { words.textContent = "Copy"; }, 2000);
      });
    });
    head.appendChild(copy);
    box.appendChild(head);
    var pre = document.createElement("pre");
    if (shell) wordsInto(pre, block.text); else pre.textContent = block.text;
    box.appendChild(pre);
    return box;
  }

  function blockElement(block) {
    if (block.kind === "code") return codeElement(block);
    if (block.kind === "table") return tableElement(block);
    if (block.kind === "list") {
      var top = block.items.reduce(function (least, item) { return Math.min(least, item.deep); }, 99);
      var made = listInto(block.items, 0, top);
      if (made.at >= block.items.length) return made.list;
      var both = document.createElement("div");
      both.appendChild(made.list);
      while (made.at < block.items.length) {
        made = listInto(block.items, made.at, top);
        both.appendChild(made.list);
      }
      return both;
    }
    var element = document.createElement(block.kind);
    if (block.kind === "blockquote") writeRich(element, block.text);
    else inlineInto(element, block.text, 0);
    return element;
  }

  function writeRich(element, text) {
    var blocks = blocksOf(text);
    var shown = element.shownBlocks || [];
    var same = 0;
    while (same < shown.length && same < blocks.length && shown[same] === blocks[same].source) same += 1;
    while (element.children.length > same) element.removeChild(element.children[element.children.length - 1]);
    blocks.slice(same).forEach(function (block) {
      var made = blockElement(block);
      element.appendChild(made);
      if (block.kind === "table") { if (tableWatch) tableWatch.observe(made); else fitTable(made); }
    });
    element.shownBlocks = blocks.map(function (block) { return block.source; });
  }

  // ----- taking text along -----
  function copyText(text, done) {
    function byHand() {
      var box = document.createElement("textarea");
      var copied = false;
      box.value = text;
      box.className = "visually-hidden";
      box.setAttribute("readonly", "");
      // A page behind an open sheet takes no focus, and so nothing can be selected in it.
      var place = openSheets[openSheets.length - 1] || body;
      place.appendChild(box);
      try { box.select(); copied = document.execCommand("copy") === true; } catch (e) { copied = false; }
      place.removeChild(box);
      done(copied);
    }
    var board = typeof navigator !== "undefined" ? navigator.clipboard : null;
    if (!board || typeof board.writeText !== "function") { byHand(); return; }
    board.writeText(text).then(function () { done(true); }, byHand);
  }
`;
