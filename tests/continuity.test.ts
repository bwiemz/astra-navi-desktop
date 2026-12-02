import { describe, expect, it, vi } from "vitest";
import {
  derivePresence,
  redactDataImageUris,
  sanitizeHandoff,
  SessionContinuityManager,
} from "../src/core/continuity.ts";
import type { ApprovalCard } from "../src/core/missionApproval.ts";

const sampleCard: ApprovalCard = {
  id: "card-1234567890abcdef",
  mission: "Deploy API",
  missionId: "m-112233",
  step: 2,
  steps: 4,
  title: "Restart api.service on proxmox?",
  where: "proxmox",
  command: "systemctl restart api.service",
  reason: "Applies updated TLS cert",
  askedAt: "2026-11-22T12:30:00.000Z",
};

describe("SessionContinuityManager & privacy isolation", () => {
  it("derives away_from_desk state and strips sensitive desktop payloads on sanitizeHandoff", () => {
    expect(derivePresence({ screenLocked: false, idleSeconds: 10, phoneOnLan: true })).toBe("at_desk");
    expect(derivePresence({ screenLocked: true, idleSeconds: 5, phoneOnLan: true })).toBe("away_from_desk");
    expect(derivePresence({ screenLocked: false, idleSeconds: 400, phoneOnLan: true })).toBe("away_from_desk");

    const sanitized = sanitizeHandoff({
      summary: "Resume check data:image/png;base64,AAAA after build",
      missionId: "m-112233",
      screenCapture: "secret-pixels",
      notifications: ["Signal from Alice"],
      desktopChat: "private chat",
    });
    expect(sanitized.summary).toBe("Resume check [redacted-image] after build");
    expect(sanitized.missionId).toBe("m-112233");
    expect(Object.keys(sanitized)).toEqual(["summary", "missionId"]);
  });

  it("issues single-use TTL-enforced handoff tickets and blocks sensitive cards from phone routing", async () => {
    let clock = 100_000;
    const offered: ApprovalCard[] = [];
    const pinged: string[] = [];

    const mgr = new SessionContinuityManager({
      now: () => clock,
      offerStationApproval: (c) => offered.push(c),
      pingPhone: (t) => {
        pinged.push(t);
      },
    });
    expect(mgr.enabled).toBe(false);
    expect(() =>
      mgr.createHandoff({ from: "desktop", to: "mobile", summary: "hi" }),
    ).toThrow(/switched off/);

    mgr.enabled = true;
    const ticket = mgr.createHandoff({
      from: "desktop",
      to: "mobile",
      summary: "Check migration status",
      missionId: "m-112233",
    });

    // Wrong destination cannot claim
    expect(mgr.claimHandoff(ticket.id, "desktop")).toBeNull();
    // Single-use claim succeeds once then invalidates
    const claimed = mgr.claimHandoff(ticket.id, "mobile");
    expect(claimed?.summary).toBe("Check migration status");
    expect(mgr.claimHandoff(ticket.id, "mobile")).toBeNull();

    // Non-sensitive approval routes to phone + KDE Connect when away_from_desk
    const awayRes = await mgr.routeApproval(
      { card: sampleCard, sensitive: false, diffSummary: "-port=80\n+port=443" },
      "away_from_desk",
    );
    expect(awayRes.deliveredTo).toEqual(["pc", "phone", "kde_connect"]);
    expect(offered[0]?.reason).toContain("+port=443");
    expect(pinged[0]).toContain("Restart api.service");

    // Sensitive approval NEVER leaves PC even when away_from_desk
    offered.length = 0;
    pinged.length = 0;
    const sensRes = await mgr.routeApproval({ card: sampleCard, sensitive: true }, "away_from_desk");
    expect(sensRes.deliveredTo).toEqual(["pc"]);
    expect(offered).toHaveLength(0);
    expect(pinged).toHaveLength(0);

    // Expired ticket rejected cleanly
    const expiring = mgr.createHandoff({ from: "mobile", to: "desktop", summary: "later" });
    clock += 6 * 60_000;
    expect(mgr.claimHandoff(expiring.id, "desktop")).toBeNull();
    vi.restoreAllMocks();
  });

  it("redacts nested, comma-whitespace, XML-prolog, URL-encoded, and unclosed SVG data:image/ URIs in O(n) time", () => {
    const cases: [string, string][] = [
      [
        "Nested data:image/svg+xml,<svg onload=alert(1)><svg onload=alert(2)></svg></svg> after nested",
        "Nested [redacted-image] after nested",
      ],
      [
        "Deep data:image/svg+xml,<svg><g><svg onload=alert(9)><circle/></svg></g></svg> tail",
        "Deep [redacted-image] tail",
      ],
      [
        "Space data:image/svg+xml, <svg onload=alert(5)></svg> after",
        "Space [redacted-image] after",
      ],
      [
        "Unclosed data:image/svg+xml,<svg><g onload=alert(1)> after build",
        "Unclosed [redacted-image] after build",
      ],
      [
        "Wrapper <div>data:image/svg+xml,<svg onload=alert(1)> hello</div>",
        "Wrapper <div>[redacted-image] hello</div>",
      ],
      [
        "AttrToken data:image/svg+xml,<svg token=secret123456></svg> after",
        "AttrToken [redacted-image] after",
      ],
      [
        'Prolog data:image/svg+xml,<?xml version="1.0"?><!-- comment --><svg><g><![CDATA[</svg>]]></g><script>var s="</svg>";</script></svg> tail',
        "Prolog [redacted-image] tail",
      ],
      [
        "Encoded data:image/svg+xml,%3Csvg%20onload=alert(1)%3E tail",
        "Encoded [redacted-image] tail",
      ],
      [
        "Markdown ![img](data:image/png;base64,AAAA) done",
        "Markdown ![img]([redacted-image]) done",
      ],
      [
        "Multi data:image/svg+xml,<svg><g onload=alert(1)> and data:image/svg+xml;utf8,<svg onload=alert(2)></svg> tail",
        "Multi [redacted-image] and [redacted-image] tail",
      ],
      [
        'QuotedParam data:image/svg+xml;charset="utf-8",<svg onload=alert(1)></svg> tail',
        "QuotedParam [redacted-image] tail",
      ],
      [
        "SpacedParam data:image/svg+xml; charset=utf-8,<svg onload=alert(1)></svg> tail",
        "SpacedParam [redacted-image] tail",
      ],
      [
        "SpacedBase64 data:image/png; base64,AAAA tail",
        "SpacedBase64 [redacted-image] tail",
      ],
      [
        'EscapedQuotedParam data:image/svg+xml;charset="a,b\\"c"; base64 ,<svg onload=alert(1)></svg> tail',
        "EscapedQuotedParam [redacted-image] tail",
      ],
      [
        'UnclosedQuotedParam data:image/svg+xml;charset="unclosed,<svg onload=alert(1)></svg> tail',
        "UnclosedQuotedParam [redacted-image] tail",
      ],
      [
        "PctSpace data:image/svg+xml,%20<svg onload=alert(1)></svg> tail",
        "PctSpace [redacted-image] tail",
      ],
      [
        "PctNewline data:image/svg+xml,%0A<svg onload=alert(1)></svg> tail",
        "PctNewline [redacted-image] tail",
      ],
      [
        "PlusWs data:image/svg+xml,+<svg onload=alert(1)></svg> tail",
        "PlusWs [redacted-image] tail",
      ],
      [
        'XmlStylesheetPi data:image/svg+xml,<?xml-stylesheet type="text/xsl" href="#x"?><svg onload=alert(1)></svg> tail',
        "XmlStylesheetPi [redacted-image] tail",
      ],
      [
        "LeadingCdata data:image/svg+xml,<![CDATA[<svg onload=alert(1)></svg>]]> tail",
        "LeadingCdata [redacted-image] tail",
      ],
      [
        "EncSpace data:image/svg+xml,%3Csvg onload=alert(1)%3E</svg> tail",
        "EncSpace [redacted-image] tail",
      ],
      [
        "EncSpaceOpenOnly data:image/svg+xml,%3Csvg onload=alert(1)%3E tail",
        "EncSpaceOpenOnly [redacted-image] tail",
      ],
      [
        'EncProlog data:image/svg+xml,%3C%3Fxml version="1.0"%3F%3E%3Csvg onload=alert(1)%3E</svg> tail',
        "EncProlog [redacted-image] tail",
      ],
      [
        "ProseCommaSpace Check data:image/png, hello world",
        "ProseCommaSpace Check [redacted-image] hello world",
      ],
      [
        "ProseBase64Space Check data:image/png;base64, after",
        "ProseBase64Space Check [redacted-image] after",
      ],
      // Reviewer 5 cases (%22/%27 self-close traps, %21/%5B/%5D preambles)
      [
        'Pct22SelfCloseTrap data:image/svg+xml,%3Csvg%20a=%22/>%22><script>alert(1)</script></svg> tail',
        "Pct22SelfCloseTrap [redacted-image] tail",
      ],
      [
        'Pct22Pct2fPct3eTrap data:image/svg+xml,%3Csvg%20a=%22%2F%3E%22><script>alert(1)</script></svg> tail',
        "Pct22Pct2fPct3eTrap [redacted-image] tail",
      ],
      [
        "Pct21Comment data:image/svg+xml,%3C%21-- c --%3E<svg onload=alert(1)></svg> tail",
        "Pct21Comment [redacted-image] tail",
      ],
      [
        "Pct21Doctype data:image/svg+xml,%3C%21DOCTYPE svg%3E<svg onload=alert(1)></svg> tail",
        "Pct21Doctype [redacted-image] tail",
      ],
      [
        "Pct21Cdata data:image/svg+xml,%3C%21%5BCDATA%5B<svg onload=alert(1)></svg>%5D%5D%3E tail",
        "Pct21Cdata [redacted-image] tail",
      ],
      // Challenger 5 Adv1-Adv15 + SmuggledUnclosed + RFC 2045 / BOM / attr data:image cases
      [
        "Adv1 data:image/svg+xml,<svg%20onload=alert(1)></svg> tail",
        "Adv1 [redacted-image] tail",
      ],
      [
        "Adv2 data:image/svg+xml,%20<svg%20onload=alert(1)></svg> tail",
        "Adv2 [redacted-image] tail",
      ],
      [
        "Adv3 data:image/svg+xml,<svg+onload=alert(1)></svg> tail",
        "Adv3 [redacted-image] tail",
      ],
      [
        'Adv4 data:image/svg+xml,<svg%20onload="alert(1)"></svg> tail',
        "Adv4 [redacted-image] tail",
      ],
      [
        "Adv5 data:image/svg+xml,%3Csvg%3E<g onload=alert(1)",
        "Adv5 [redacted-image]",
      ],
      [
        "Adv6 data:image/svg+xml,%3Csvg%3E<svg onload=alert(1)",
        "Adv6 [redacted-image]",
      ],
      [
        'Adv7 data:image/svg+xml,%3Csvg%3E<g title="unclosed><svg onload=alert(1)></svg>',
        "Adv7 [redacted-image]",
      ],
      [
        "Adv8 data:image/svg+xml,%3Csvg%3E<!-- unclosed <svg onload=alert(1)></svg>",
        "Adv8 [redacted-image]",
      ],
      [
        "Adv9 data:image/svg+xml,%3Csvg%3E<![CDATA[ unclosed <svg onload=alert(1)></svg>",
        "Adv9 [redacted-image]",
      ],
      [
        "Adv10 data:image/svg+xml;charset='utf-8',<svg onload=alert(1)></svg> tail",
        "Adv10 [redacted-image] tail",
      ],
      [
        "Adv11 data:image/svg+xml;foo=a*b,<svg onload=alert(1)></svg> tail",
        "Adv11 [redacted-image] tail",
      ],
      [
        "Adv12 data:image/svg+xml,<svg>data:image/png,abc <svg onload=alert(1)></svg></svg> tail",
        "Adv12 [redacted-image] tail",
      ],
      [
        'Adv13 data:image/svg+xml,%3C?xml%20version="1.0"?%3E<svg%20onload=alert(1)></svg> tail',
        "Adv13 [redacted-image] tail",
      ],
      [
        "Adv14 data:image/svg+xml,\uFEFF<svg onload=alert(1)></svg> tail",
        "Adv14 [redacted-image] tail",
      ],
      [
        'Adv15 data:image/svg+xml,%3Csvg%3E%3Cg title="x%3E%3Csvg onload=alert(1)%3E%3C/svg%3E',
        "Adv15 [redacted-image]",
      ],
      [
        "SmuggledUnclosed data:image/svg+xml,<svg>data:image/png,abc <svg onload=alert(1)></svg> tail",
        "SmuggledUnclosed [redacted-image] tail",
      ],
      [
        "SingleQuotedComma data:image/svg+xml;charset='a,b';base64,<svg onload=alert(1)></svg> tail",
        "SingleQuotedComma [redacted-image] tail",
      ],
      [
        "SingleQuotedUnclosed data:image/svg+xml;charset='unclosed,<svg onload=alert(1)></svg> tail",
        "SingleQuotedUnclosed [redacted-image] tail",
      ],
      [
        "Rfc2231 data:image/svg+xml;filename*=utf-8''a!#$%&^_`|~b.svg,<svg onload=alert(1)></svg> tail",
        "Rfc2231 [redacted-image] tail",
      ],
      [
        "BomEnc data:image/svg+xml,%EF%BB%BF<svg onload=alert(1)></svg> tail",
        "BomEnc [redacted-image] tail",
      ],
      [
        "EncAttrData data:image/svg+xml,%3Csvg%20title=%22data:image/png,abc%22%20onload=alert(1)%3E%3C/svg%3E tail",
        "EncAttrData [redacted-image] tail",
      ],
      // Challenger 6 & Explorer 2 preamble / <g><svg> / header smuggling regressions
      [
        "NewBypass1 data:image/svg+xml,<svg>data:image/svg+xml,<!-- x --><g onload=alert(1)><svg onload=alert(2)></svg>",
        "NewBypass1 [redacted-image]",
      ],
      [
        'NewBypass2 data:image/svg+xml,<svg>data:image/svg+xml,<?xml version="1.0"?><g onload=alert(1)><svg onload=alert(2)></svg>',
        "NewBypass2 [redacted-image]",
      ],
      [
        "NewBypass3 data:image/svg+xml,<svg>data:image/svg+xml,<![CDATA[x]]><g onload=alert(1)>",
        "NewBypass3 [redacted-image]",
      ],
      [
        "NewBypassTrailing data:image/svg+xml,<svg>data:image/svg+xml,<!-- x --><g onload=1><svg onload=2></svg> trailing",
        "NewBypassTrailing [redacted-image] trailing",
      ],
      [
        "NewBypassPct data:image/svg+xml,<svg>data:image/svg+xml,%3C%21-- x --%3E%3Cg onload=1%3E%3Csvg onload=2%3E%3C/svg%3E trailing",
        "NewBypassPct [redacted-image] trailing",
      ],
      [
        'NewBypassMultiPreamble data:image/svg+xml,<svg>data:image/svg+xml,<?xml version="1.0"?><!DOCTYPE svg><!-- c --><![CDATA[a]]><g onload=1><svg onload=2></svg> trailing',
        "NewBypassMultiPreamble [redacted-image] trailing",
      ],
      [
        "MultiPreambleValid data:image/svg+xml,<svg><g onload=alert(1)> and data:image/svg+xml,<!-- c --><svg onload=alert(2)></svg> tail",
        "MultiPreambleValid [redacted-image] and [redacted-image] tail",
      ],
      [
        "TopLevelCommentGSvg data:image/svg+xml,<!-- x --><g onload=1><svg onload=2></svg> trailing",
        "TopLevelCommentGSvg [redacted-image] trailing",
      ],
      [
        "TopLevelCommentSpaceGSvg data:image/svg+xml,<!-- x --> <g onload=1><svg onload=2></svg> trailing",
        "TopLevelCommentSpaceGSvg [redacted-image] trailing",
      ],
      [
        'TopLevelXmlPiGSvg data:image/svg+xml,<?xml version="1.0"?><g onload=1><svg onload=2></svg> trailing',
        "TopLevelXmlPiGSvg [redacted-image] trailing",
      ],
      [
        'HeaderCloseSvgSmuggle data:image/svg+xml,<svg>data:image/svg+xml;a="</svg>",<svg onload=alert(1)></svg> tail',
        "HeaderCloseSvgSmuggle [redacted-image][redacted-image] tail",
      ],
      [
        'HeaderCloseSvgSmuggleSecond data:image/svg+xml,<svg>data:image/png,abc data:image/svg+xml;a="</svg>",<svg onload=alert(1)></svg> tail',
        "HeaderCloseSvgSmuggleSecond [redacted-image] tail",
      ],
      // Reviewer 7 & Challenger 7 top-level preamble + <g> / DOCTYPE bracket-trap / post-preamble tag regressions
      [
        "Rev7TopGCloseSvg data:image/svg+xml,<!-- x --><g></svg><svg onload=alert(1)></svg>",
        "Rev7TopGCloseSvg [redacted-image]",
      ],
      [
        'Rev7TopGHeaderCloseSvg data:image/svg+xml,<!-- x --><g>data:image/svg+xml;a="</svg>",<svg onload=alert(1)></svg>',
        "Rev7TopGHeaderCloseSvg [redacted-image][redacted-image]",
      ],
      [
        "Rev7TopGSelfCloseSvg data:image/svg+xml,<!-- x --><g><svg/><svg onload=alert(1)></svg>",
        "Rev7TopGSelfCloseSvg [redacted-image]",
      ],
      [
        "Rev7TopGSelfCloseSvgG data:image/svg+xml,<!-- x --><g><svg/><g onload=alert(1)></g>",
        "Rev7TopGSelfCloseSvgG [redacted-image]",
      ],
      [
        'Rev7TopXmlPiGCloseSvg data:image/svg+xml,<?xml version="1.0"?><g></svg><svg onload=alert(1)></svg>',
        "Rev7TopXmlPiGCloseSvg [redacted-image]",
      ],
      [
        "Rev7TopCommentGSvgG data:image/svg+xml,<!-- x --><g><svg onload=alert(1)></svg><g onload=alert(2)></g>",
        "Rev7TopCommentGSvgG [redacted-image]",
      ],
      [
        "Rev7TopCommentGRectCloseSvg data:image/svg+xml,<!-- x --><g><rect/></svg><svg onload=alert(1)></svg>",
        "Rev7TopCommentGRectCloseSvg [redacted-image]",
      ],
      [
        "Chall7TopCommentGThenCloseSvg data:image/svg+xml,<!-- x --><g onload=alert(1)></svg><svg onload=alert(2)></svg>",
        "Chall7TopCommentGThenCloseSvg [redacted-image]",
      ],
      [
        "Chall7TopCommentGHeaderSingleQuote data:image/svg+xml,<!-- x --><g>data:image/svg+xml;a='</svg>',<svg onload=alert(1)></svg>",
        "Chall7TopCommentGHeaderSingleQuote [redacted-image][redacted-image]",
      ],
      [
        "Chall7DoctypeCommentBracketTrap data:image/svg+xml,<!DOCTYPE svg [ <!-- ]> --> ]><svg onload=alert(1)></svg>",
        "Chall7DoctypeCommentBracketTrap [redacted-image]",
      ],
      [
        "Chall7DoctypePiBracketTrap data:image/svg+xml,<!DOCTYPE svg [ <?pi ]> ?> ]><svg onload=alert(1)></svg>",
        "Chall7DoctypePiBracketTrap [redacted-image]",
      ],
      [
        "Chall7StrayCloseSvg data:image/svg+xml,<!-- x --></svg><svg onload=alert(1)></svg>",
        "Chall7StrayCloseSvg [redacted-image]",
      ],
      [
        "Chall7WeirdBangTag data:image/svg+xml,<!-- x --><!weird><svg onload=alert(1)></svg>",
        "Chall7WeirdBangTag [redacted-image]",
      ],
      [
        "Chall7NumericTag data:image/svg+xml,<!-- x --><123><svg onload=alert(1)></svg>",
        "Chall7NumericTag [redacted-image]",
      ],
      [
        "Chall7NumericPi data:image/svg+xml,<!-- x --><?123?><svg onload=alert(1)></svg>",
        "Chall7NumericPi [redacted-image]",
      ],
      [
        "Chall7EmptyPi data:image/svg+xml,<??><svg onload=alert(1)></svg>",
        "Chall7EmptyPi [redacted-image]",
      ],
      [
        "TopCommentClosedGThenSvg data:image/svg+xml,<!-- x --><g onload=1></g><svg onload=2></svg> tail",
        "TopCommentClosedGThenSvg [redacted-image] tail",
      ],
      [
        "TopCommentClosedGSvgClosedG data:image/svg+xml,<!-- x --><g><svg></svg></g> <p>safe</p>",
        "TopCommentClosedGSvgClosedG [redacted-image] <p>safe</p>",
      ],
      [
        "Wrapper <div>data:image/svg+xml,<!-- x --></div>",
        "Wrapper <div>[redacted-image]</div>",
      ],
      [
        "PctEncodedDoctypeCommentBracket data:image/svg+xml,<!DOCTYPE svg [ %3C%21-- ]> --%3E ]><svg onload=1></svg>",
        "PctEncodedDoctypeCommentBracket [redacted-image]",
      ],
      [
        "PctEncodedStrayCloseSvg data:image/svg+xml,<!-- x -->%3C%2Fsvg%3E<svg onload=1></svg>",
        "PctEncodedStrayCloseSvg [redacted-image]",
      ],
      // Challenger 8 >64-char wrapper tag, 260-tag openCounts overflow, and malformed </div <svg> regressions
      [
        "long_tag_self_close_svg_then_svg data:image/svg+xml,<!-- x --><custom_svg_wrapper_element_name_exceeding_sixty_four_chars_abcdef><svg/><svg onload=alert(1)></svg>",
        "long_tag_self_close_svg_then_svg [redacted-image]",
      ],
      [
        "long_tag_svg_then_g data:image/svg+xml,<!-- x --><custom_svg_wrapper_element_name_exceeding_sixty_four_chars_abcdef><svg onload=alert(1)></svg><g onload=alert(2)></g>",
        "long_tag_svg_then_g [redacted-image]",
      ],
      [
        'long_tag_xmlpi_svg_then_svg data:image/svg+xml,<?xml version="1.0"?><custom_svg_wrapper_element_name_exceeding_sixty_four_chars_abcdef><svg></svg><svg onload=alert(1)></svg></custom_svg_wrapper_element_name_exceeding_sixty_four_chars_abcdef>',
        "long_tag_xmlpi_svg_then_svg [redacted-image]",
      ],
      [
        "long_tag_pct_encoded_self_close_svg data:image/svg+xml,<!-- x --><custom_svg_wrapper_element_name_exceeding_sixty_four_chars_%61bcdef><svg/><svg onload=alert(1)></svg>",
        "long_tag_pct_encoded_self_close_svg [redacted-image]",
      ],
      [
        'long_tag_pct_matched_close_preserves_tail data:image/svg+xml,<?xml version="1.0"?><custom_svg_wrapper_element_name_exceeding_sixty_four_chars_abcdef><svg></svg><svg onload=alert(1)></svg></custom_svg_wrapper_element_name_exceeding_sixty_four_chars_%61bcdef> safe',
        "long_tag_pct_matched_close_preserves_tail [redacted-image] safe",
      ],
      [
        `open_counts_260_overflow data:image/svg+xml,<!-- x -->${Array.from({ length: 260 }, (_, i) => `<t${i}>`).join("")}<svg/><svg onload=1></svg>`,
        "open_counts_260_overflow [redacted-image]",
      ],
      [
        `open_counts_260_overflow_closed_tail data:image/svg+xml,<!-- x -->${Array.from({ length: 260 }, (_, i) => `<t${i}>`).join("")}<svg/><svg onload=1></svg>${Array.from({ length: 260 }, (_, i) => `</t${259 - i}>`).join("")} safe`,
        "open_counts_260_overflow_closed_tail [redacted-image] safe",
      ],
      [
        "malformed_closing_tag_before_svg data:image/svg+xml,<!-- x --></div <svg onload=1></svg>",
        "malformed_closing_tag_before_svg [redacted-image]",
      ],
    ];

    const mgr = new SessionContinuityManager({ enabled: true });
    for (const [input, expected] of cases) {
      expect(redactDataImageUris(input)).toBe(expected);
      expect(sanitizeHandoff({ summary: input }).summary).toBe(expected);
      expect(mgr.createHandoff({ from: "desktop", to: "mobile", summary: input }).summary).toBe(
        expected,
      );
    }

    // routeApproval scrubs escalation title, reason, and diffSummary
    const offered: ApprovalCard[] = [];
    const pinged: string[] = [];
    const approvalMgr = new SessionContinuityManager({
      enabled: true,
      offerStationApproval: (c) => offered.push(c),
      pingPhone: (t) => {
        pinged.push(t);
      },
    });
    return approvalMgr
      .routeApproval(
        {
          card: {
            ...sampleCard,
            title: "Check data:image/svg+xml,<svg onload=alert(1)></svg> status",
            reason: "Reason sk-live-secret987654321",
          },
          sensitive: false,
          diffSummary: "Diff data:image/svg+xml, <svg onload=alert(2)></svg>",
        },
        "away_from_desk",
      )
      .then(() => {
        expect(offered[0]?.title).toBe("Check [redacted-image] status");
        expect(offered[0]?.reason).toContain("[redacted-secret]");
        expect(offered[0]?.reason).toContain("Diff [redacted-image]");
        expect(offered[0]?.reason).not.toContain("onload=alert");
        expect(pinged[0]).toBe("Approval needed: Check [redacted-image] status");

        // Pre-allocate 1x (~20KB) and 16x (~320KB) inputs OUTSIDE timed blocks.
        // An O(n) scanner scales <= 16x; any O(n^2) regression scales ~256x.
        const N1 = 20_000;
        const N16 = 320_000;
        const stressSpecs: Array<{
          name: string;
          make: (len: number) => string;
          check: (out: string) => void;
        }> = [
          {
            name: "unclosed_svg_attrs",
            make: (n) => `data:image/svg+xml,<svg ${"a".repeat(n)}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "nested_svg_open",
            make: (n) => `data:image/svg+xml,${"<svg>".repeat(Math.floor(n / 5))}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "unclosed_script_in_svg",
            make: (n) => `data:image/svg+xml,<svg>${"<script>".repeat(Math.floor(n / 8))}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "pct3c_svg_attrs",
            make: (n) => `data:image/svg+xml,%3Csvg%20${"a".repeat(n)}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "pct3c_svg_tags",
            make: (n) => `data:image/svg+xml,${"%3Csvg%3E".repeat(Math.floor(n / 8))}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "pct3c_spam",
            make: (n) => `data:image/svg+xml,${"%3C".repeat(Math.floor(n / 3))}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "pct3c_aborted_inner_tags",
            make: (n) => `data:image/svg+xml,%3Csvg%3E${"%3Ca ".repeat(Math.floor(n / 5))}`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "unclosed_double_quote_params",
            make: (n) => `${'data:image/png;a="x'.repeat(Math.floor(n / 19))}`,
            check: (out) => expect(out).not.toContain("<svg"),
          },
          {
            name: "unclosed_single_quote_params",
            make: (n) => `${"data:image/png;a='x".repeat(Math.floor(n / 19))}`,
            check: (out) => expect(out).not.toContain("<svg"),
          },
          {
            name: "unclosed_double_quote_tail",
            make: (n) => `data:image/png;a="x${"b".repeat(n)}`,
            check: (out) => expect(out).toContain("data:image/png"),
          },
          {
            name: "unclosed_single_quote_tail",
            make: (n) => `data:image/png;a='x${"b".repeat(n)}`,
            check: (out) => expect(out).toContain("data:image/png"),
          },
          {
            name: "many_semicolon_params",
            make: (n) => `data:image/svg+xml;${"a=1;".repeat(Math.floor(n / 4))},<svg></svg>`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "many_semicolon_params_nocomma",
            make: (n) => `data:image/svg+xml;${"a=1;".repeat(Math.floor(n / 4))}`,
            check: (out) => expect(out.startsWith("data:image/svg+xml;")).toBe(true),
          },
          {
            name: "many_rfc2045_star_params",
            make: (n) => `data:image/svg+xml;${"a=1*2;".repeat(Math.floor(n / 6))},<svg></svg>`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "repeated_data_uri_open_svg",
            make: (n) => "data:image/svg+xml,<svg>".repeat(Math.floor(n / 24)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "repeated_data_uri_pct3c_svg",
            make: (n) => "data:image/svg+xml,%3Csvg%3E".repeat(Math.floor(n / 28)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "repeated_data_uri_comment_unclosed",
            make: (n) => "data:image/svg+xml,<svg>data:image/svg+xml,<!-- x -->".repeat(Math.floor(n / 52)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "repeated_data_uri_closed_inner",
            make: (n) =>
              "data:image/svg+xml,<svg>" + "data:image/svg+xml,<svg></svg>".repeat(Math.floor((n - 24) / 30)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "unclosed_svg_with_trailing_closed_pair",
            make: (n) =>
              "data:image/svg+xml,<svg>" +
              "data:image/svg+xml,<svg>".repeat(Math.floor((n - 54) / 24)) +
              "data:image/svg+xml,<svg></svg>",
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "alternating_closed_and_unclosed_inner",
            make: (n) =>
              "data:image/svg+xml,<svg>data:image/svg+xml,<svg></svg>" +
              "data:image/svg+xml,<svg>".repeat(Math.floor((n - 54) / 24)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "doctype_comment_bracket_repeat",
            make: (n) => "data:image/svg+xml," + "<!DOCTYPE svg [ <!-- ]> --> ]>".repeat(Math.floor(n / 30)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "doctype_pi_bracket_repeat",
            make: (n) => "data:image/svg+xml," + "<!DOCTYPE svg [ <?pi ]> ?> ]>".repeat(Math.floor(n / 28)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "post_preamble_stray_close_svg",
            make: (n) => "data:image/svg+xml,<!-- x -->" + "</svg>".repeat(Math.floor(n / 6)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "post_preamble_weird_bang_tag",
            make: (n) => "data:image/svg+xml,<!-- x -->" + "<!weird>".repeat(Math.floor(n / 8)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "post_preamble_numeric_tag",
            make: (n) => "data:image/svg+xml,<!-- x -->" + "<123>".repeat(Math.floor(n / 5)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "post_preamble_empty_pi",
            make: (n) => "data:image/svg+xml," + "<??>".repeat(Math.floor(n / 4)),
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "long_tag_name_over_64",
            make: (n) => `data:image/svg+xml,<!-- x --><${"a".repeat(n)}><svg/><svg onload=1></svg>`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "long_pct_tag_name_over_64",
            make: (n) =>
              `data:image/svg+xml,<!-- x --><${"%61".repeat(Math.floor(n / 3))}><svg/><svg onload=1></svg>`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
          {
            name: "open_counts_260_plus_overflow",
            make: (n) =>
              `data:image/svg+xml,<!-- x -->${Array.from({ length: Math.floor(n / 8) }, (_, i) => `<t${i}>`).join("")}<svg/><svg onload=1></svg>`,
            check: (out) => expect(out).toBe("[redacted-image]"),
          },
        ];

        const prebuilt = stressSpecs.map((s) => ({
          ...s,
          small: s.make(N1),
          large: s.make(N16),
        }));

        // Warm up V8 JIT outside measurement
        for (const item of prebuilt) {
          item.check(redactDataImageUris(item.small));
        }

        const minElapsedMs = (input: string, reps = 3): number => {
          let best = Number.POSITIVE_INFINITY;
          for (let r = 0; r < reps; r += 1) {
            const t0 = performance.now();
            const out = redactDataImageUris(input);
            const dt = performance.now() - t0;
            if (out.length < 0) throw new Error("unreachable");
            if (dt < best) best = dt;
          }
          return best;
        };

        for (const item of prebuilt) {
          item.check(redactDataImageUris(item.large));
          const tSmall = minElapsedMs(item.small);
          const tLarge = minElapsedMs(item.large);
          // 16x input size: O(n) <= ~16x (40x ceiling + 1ms noise floor tolerates worker contention);
          // O(n^2) scales ~256x and exceeds both the 40x relative ratio and 250ms cap.
          expect(tLarge, `${item.name}: 1x=${tSmall.toFixed(2)}ms 16x=${tLarge.toFixed(2)}ms`).toBeLessThanOrEqual(
            Math.max(tSmall, 1) * 40,
          );
          expect(tLarge, `${item.name} absolute ceiling`).toBeLessThan(250);
        }
      });
  });
});
