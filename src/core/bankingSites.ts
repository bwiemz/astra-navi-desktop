import {
  CANONICAL_BANKING_DOMAINS,
  extractHostnameFromUrlLike,
  isFileName,
  isPublicNonBankingSubdomainOf,
  trimTrailingDots,
} from "./privacyDefaults.ts";

/**
 * Whether a browser shows a bank, judged by where it is: the address in its address field, that of
 * its tab, or the one read in its toolbar. Only for that. Text that mentions a site (a note, a
 * message, a tool's answer, a link, a cell) is judged by `isBankingUrl` and its short list: one who
 * works at a bank, or writes to somebody there, is not at its counter.
 */

/**
 * Banking and money sites by the domain a customer signs in on, grouped by region, beside those in
 * `CANONICAL_BANKING_DOMAINS`. A name covers itself and everything under it (`mijn.ing.nl`), never a
 * longer name that only ends the same way (`programming.nl`), so each entry must be a domain the
 * bank itself holds. Sites whose own name says "bank" as a word (`www.bank.example`) are known
 * without an entry.
 */
const BANKING_SITES_BY_REGION: Readonly<Record<string, string>> = {
  paymentsBrokersAndCrypto: `
    klarna.com cash.app binance.com wealthsimple.com mercadopago.com mercadopago.com.br
    mercadopago.com.ar mercadopago.com.mx picpay.com degiro.nl degiro.com scalable.capital
    flatex.de nequi.com.co transferwise.com ibkr.com fidelity.co.uk alipay.com skrill.com
    neteller.com payoneer.com trading212.com etoro.com saxobank.com hl.co.uk ajbell.co.uk
    freetrade.io webull.com wealthfront.com betterment.com crypto.com bitstamp.net gemini.com
    bitvavo.com bybit.com kucoin.com holvi.com naranjax.com uala.com.ar
    questrade.com troweprice.com`,
  unitedStates: `
    jpmorgan.com truist.com regions.com key.com 53.com huntington.com mtb.com citizensbank.com
    citizensbankonline.com bmo.com bmoharris.com firstcitizens.com svb.com santanderbank.com
    navyfederal.org becu.org penfed.org schoolsfirstfcu.org alliantcreditunion.org usaa.com
    sofi.com chime.com varomoney.com synchrony.com synchronybank.com marcus.com axosbank.com
    frostbank.com zionsbank.com comerica.com firsthorizon.com eastwestbank.com flagstar.com
    popular.com keybank.com barclaycardus.com barclaysus.com citicards.com accountonline.com
    wellsfargoadvisors.com merrilledge.com mymerrill.com morganstanley.com tdameritrade.com bbt.com
    suntrust.com bofa.com bofaml.com citibankonline.com citidirect.com hsbcinnovationbanking.com
    fs.ml.com golden1.com secu.org websterbank.com associatedbank.com arvest.com oldnational.com
    umb.com bokfinancial.com bankofoklahoma.com hsbc.bm mysynchrony.com`,
  canada: `
    rbc.com rbcroyalbank.com royalbank.com td.com tdcanadatrust.com scotiabank.com scotiaonline.com
    cibc.com bnc.ca nbc.ca desjardins.com tangerine.ca simplii.com eqbank.ca hsbc.ca atb.com
    laurentianbank.ca vancity.com meridiancu.ca pcfinancial.ca capitalone.ca tdbank.ca`,
  latinAmerica: `
    itau.com.br itau.cl itau.com.uy bradesco.com.br banco.bradesco nubank.com.br nubank.com
    nu.com.mx nu.com.co bb.com.br caixa.gov.br santander.com.br santander.com.mx santander.cl
    santander.com.ar santander.com.uy safra.com.br btgpactual.com bancointer.com.br inter.co
    c6bank.com.br banrisul.com.br sicoob.com.br sicredi.com.br banamex.com citibanamex.com bbva.mx
    bbva.com.ar bbva.com.co bbva.pe banorte.com hsbc.com.mx scotiabank.com.mx scotiabankchile.cl
    scotiabankcolpatria.com scotiabank.com.pe inbursa.com bancoppel.com bancoazteca.com.mx
    banregio.com bancochile.cl bancoestado.cl bci.cl bice.cl bancofalabella.cl bancolombia.com
    bancolombia.com.co davivienda.com bancodebogota.com bancodebogota.com.co
    bancodeoccidente.com.co grupoaval.com viabcp.com interbank.pe galicia.ar bancogalicia.com
    macro.com.ar bna.com.ar bancoprovincia.com.ar icbc.com.ar brou.com.uy pichincha.com
    bancoguayaquil.com bancogeneral.com baccredomatic.com bancobrasil.com.br bancodobrasil.com.br
    itau.co itau.com.py bradesconetempresa.b.br bancopan.com.br bancomer.com scotiabank.cl
    bancosecurity.cl transaccionesbancolombia.com bancodebogota.co avvillas.com.co
    bancopopular.com.co bancocajasocial.com bn.com.pe bancogalicia.com.ar santanderrio.com.ar
    bancociudad.com.ar bancopatagonia.com.ar supervielle.com.ar hsbc.com.ar bncr.fi.cr bancobcr.com
    santandernet.com.br pagbank.com.br pagseguro.uol.com.br neon.com.br banesco.com
    mercantilbanco.com brubank.com`,
  unitedKingdomAndIreland: `
    barclays barclaycard.co.uk hsbc.co.uk lloydsbank.com lloydsbank.co.uk halifax.co.uk
    halifax-online.co.uk bankofscotland.co.uk natwest.com rbs.co.uk rbs.com ulsterbank.co.uk
    ulsterbank.ie coutts.com nationwide.co.uk nwolb.com santander.co.uk starlingbank.com
    chase.co.uk tsb.co.uk firstdirect.com co-operativebank.co.uk virginmoney.com
    metrobankonline.co.uk tescobank.com sainsburysbank.co.uk mbna.co.uk aldermore.co.uk
    atombank.co.uk zopa.com ybs.co.uk skipton.co.uk coventrybuildingsociety.co.uk
    leedsbuildingsociety.co.uk nsandi.com aib.ie aibgb.co.uk bankofireland.com permanenttsb.ie
    barclays.net hsbcnet.com hsbcprivatebank.com rbsdigital.com ulsterbankanytimebanking.co.uk
    ulsterbankanytimebanking.ie triodos.co.uk cahoot.com smile.co.uk cbonline.co.uk ybonline.co.uk
    365online.com open24.ie ptsb.ie danskebank.ie capitalone.co.uk
    tide.co mettle.co.uk paragonbank.co.uk`,
  germanyAustriaSwitzerland: `
    sparkasse.de berliner-sparkasse.de haspa.de sskm.de ksk-koeln.de sparkasse-koelnbonn.de
    frankfurter-sparkasse.de naspa.de sparkasse-hannover.de sparkasse-nuernberg.de ospa.de dkb.de
    n26.com commerzbank.de commerzbank.com postbank.de deutsche-bank.de deutsche-bank.com db.com
    deutschebank.com norisbank.de comdirect.de consorsbank.de ing.de ing-diba.de targobank.de
    santander.de hypovereinsbank.de vr.de volksbank.de volksbank-eg.de berliner-volksbank.de
    sparda.de sparda-bank-hamburg.de sparda-west.de sparda-m.de sparda-b.de psd-bank.de gls.de
    triodos.de umweltbank.de apobank.de bbbank.de c24.de c24bank.de tomorrow.one traderepublic.com
    lbbw.de bw-bank.de nordlb.de helaba.de helaba.com bayernlb.de olb.de degussa-bank.de
    sparkasse.at erstebank.at erstegroup.com raiffeisen.at rbinternational.com bankaustria.at
    bawag.at bawagpsk.com easybank.at volksbank.at oberbank.at bks.at btv.at hypo.at ubs.com
    credit-suisse.com postfinance.ch raiffeisen.ch zkb.ch bcv.ch bcge.ch bekb.ch lukb.ch sgkb.ch
    blkb.ch valiant.ch migrosbank.ch cler.ch swissquote.ch swissquote.com neon-free.ch yuh.com
    llb.li lgt.com hsbc.de rabobank.de banknorwegian.de barclays.de barclaycard.de
    1822direkt.de kskbb.de kskwn.de ksklb.de openbank.de santanderconsumer.de volkswagenbank.de
    kontist.com easybank.de hypo-noe.at
    kskgp.de nospa.de mbs.de lzo.com hvb.de gls-online-filiale.de vivid.money akb.ch tkb.ch gkb.ch
    szkb.ch zugerkb.ch nkb.ch okb.ch ukb.ch glkb.ch shkb.ch bkb.ch bcf.ch bcvs.ch bancastato.ch`,
  netherlandsBelgiumLuxembourg: `
    ing.com ing.nl ing.be ing.lu rabobank.nl rabobank.com rabobank.be abnamro.nl abnamro.com
    snsbank.nl asnbank.nl asnbank.com regiobank.nl triodos.nl triodos.com triodos.be bunq.com
    knab.nl vanlanschotkempen.com nibc.nl kbc.be kbc.com kbcbrussels.be cbc.be belfius.be
    belfius.com bnpparibasfortis.be bnpparibasfortis.com argenta.be crelan.be beobank.be
    keytradebank.be hellobank.be bil.com bcee.lu spuerkeess.lu bgl.lu openbank.nl icscards.nl
    deutschebank.be nagelmackers.be medirect.be vdk.be axabank.be sns.nl brandnewday.nl fintro.be`,
  france: `
    bnpparibas bnpparibas.com bnpparibas.fr bnpparibas.net credit-agricole.fr credit-agricole.com
    ca-cib.com societegenerale.fr societegenerale.com sg.fr creditmutuel.fr creditmutuel.com cic.fr
    caisse-epargne.fr banquepopulaire.fr bpce.fr labanquepostale.fr lcl.fr boursorama.com
    boursobank.com hellobank.fr fortuneo.fr monabanq.com ing.fr hsbc.fr ccf.fr axabanque.fr
    bforbank.com nickel.eu qonto.com shine.fr credit-cooperatif.coop natixis.com banque-france.fr
    credit-du-nord.fr cmb.fr cmso.com bred.fr orangebank.fr palatine.fr`,
  spainAndPortugal: `
    santander.com bancosantander.es openbank.es openbank.com bbva.com bbva.es caixabank.es
    caixabank.com lacaixa.es imagin.com bancsabadell.com bancosabadell.com bankinter.com
    bankinter.es kutxabank.es unicajabanco.es unicaja.es ibercaja.es abanca.com cajamar.es
    cajasur.es laboralkutxa.com ing.es evobanco.com wizink.es ruralvia.com santander.pt
    millenniumbcp.pt cgd.pt novobanco.pt bancobpi.pt activobank.pt montepio.pt montepio.org
    creditoagricola.pt bankinter.pt ingdirect.es bbvanetcash.com myinvestor.es bpinet.pt
    bancoctt.pt santandertotta.pt`,
  italyGreeceMaltaCyprus: `
    unicredit.it unicreditgroup.eu unicredit.eu intesasanpaolo.com bancobpm.it bper.it mps.it
    bnl.it fineco.it finecobank.com mediobanca.com mediobancapremier.com bancasella.it sella.it
    credem.it popso.it bancamediolanum.it creditoemiliano.it ing.it isybank.com hype.it
    illimity.com illimitybank.com credit-agricole.it cassacentrale.it volksbank.it widiba.it
    postepay.it securelogin.poste.it bancopostaonline.poste.it postepay.poste.it
    bancopostaimpresaonline.poste.it piraeusbank.gr eurobank.gr nbg.gr alpha.gr attica-bank.gr
    bov.com hsbc.com.mt bankofcyprus.com bankofcyprus.com.cy hellenicbank.com ingdirect.it bbva.it
    bpergroup.net relaxbanking.it chebanca.it winbank.gr`,
  nordicsAndBaltics: `
    nordea.com nordea.fi nordea.se nordea.no nordea.dk danskebank.dk danskebank.com danskebank.fi
    danskebank.se danskebank.no danskebank.co.uk dnb.no sbanken.no sparebank1.no nordnet.no
    nordnet.se nordnet.dk nordnet.fi seb.se sebgroup.com seb.ee seb.lt seb.lv handelsbanken.com
    handelsbanken.se handelsbanken.no handelsbanken.co.uk handelsbanken.nl swedbank.se swedbank.com
    swedbank.ee swedbank.lt swedbank.lv lansforsakringar.se skandia.se sbab.se icabanken.se
    avanza.se jyskebank.dk sydbank.dk nykredit.dk spks.dk al-bank.dk lunar.app storebrand.no
    sr-bank.no op.fi s-pankki.fi alandsbanken.fi aktia.fi poppankki.fi saastopankki.fi omasp.fi
    bankid.no bankid.com landsbankinn.is islandsbanki.is arionbanki.is lhv.ee luminor.ee luminor.lt
    luminor.lv citadele.lv citadele.lt sb.lt cooppank.ee danskebank.lt danskebank.lv seb.dk seb.fi
    seb.no seb.de handelsbanken.dk handelsbanken.fi banknorwegian.no banknorwegian.se
    banknorwegian.dk banknorwegian.fi vestjyskbank.dk resursbank.se artea.lt sparnord.dk
    nordjyskebank.dk`,
  centralAndEasternEurope: `
    mbank.pl pkobp.pl ipko.pl inteligo.pl pekao.com.pl pekao24.pl santander.pl ing.pl millennium.pl
    millenniumbank.pl bnpparibas.pl aliorbank.pl credit-agricole.pl nestbank.pl velobank.pl
    bosbank.pl citibank.pl bankmillennium.pl csob.cz csob.sk kb.cz csas.cz unicreditbank.cz rb.cz
    moneta.cz airbank.cz fio.cz mbank.cz slsp.sk tatrabanka.sk vub.sk otpbank.hu kh.hu erstebank.hu
    raiffeisen.hu mbhbank.hu cib.hu unicreditbank.hu bancatransilvania.ro btrl.ro bcr.ro brd.ro
    ing.ro raiffeisen.ro unicredit.ro cec.ro dskbank.bg ubb.bg fibank.bg postbank.bg
    unicreditbulbank.bg nlb.si nkbm.si otpbanka.si pbz.hr zaba.hr erstebank.hr otpbanka.hr rba.hr
    privatbank.ua privat24.ua monobank.ua oschadbank.ua raiffeisen.ua sense.com.ua sberbank.ru
    sberbank.com sber.ru vtb.ru alfabank.ru tbank.ru tinkoff.ru gazprombank.ru rshb.ru psbank.ru
    open.ru sovcombank.ru raiffeisen.ru rosbank.ru belarusbank.by maib.md victoriabank.md
    aikbanka.rs bancaintesa.rs otpbanka.rs raiffeisenbank.rs ingbank.pl centrum24.pl millenet.pl
    citibankonline.pl unicreditbanking.net unicreditbank.sk unicreditbank.si unicreditbank.ba
    unicreditbank.rs creditas.cz primabanka.sk granitbank.hu homebank.ro 24banking.ro
    raiffeisenonline.ro intesasanpaolobank.ro dskdirect.bg pochtabank.ru mkb.ru sensebank.ua
    pumb.ua ukrsibbank.com otpbank.com.ua citihandlowy.pl`,
  turkeyMiddleEastAndAfrica: `
    ziraatbank.com.tr isbank.com.tr garantibbva.com.tr garantibbva.com garanti.com.tr akbank.com
    yapikredi.com.tr halkbank.com.tr vakifbank.com.tr qnb.com.tr qnbfinansbank.com denizbank.com
    ing.com.tr ingbank.com.tr teb.com.tr kuveytturk.com.tr enpara.com papara.com bankhapoalim.co.il
    bankleumi.co.il leumi.co.il discountbank.co.il mizrahi-tefahot.co.il fibi.co.il onezerobank.com
    emiratesnbd.com bankfab.com adcb.com dib.ae mashreq.com mashreqbank.com adib.ae rakbank.ae
    cbd.ae hsbc.ae alrajhibank.com.sa alahli.com sab.com riyadbank.com alinma.com bankalbilad.com
    qnb.com cbq.qa kfh.com nbk.com burgan.com bankmuscat.com nbb.com nbbonline.com arabbank.com
    nbe.com.eg cibeg.com banquemisr.com qnbalahli.com attijariwafabank.com attijariwafa.com gbp.ma
    bmcebank.ma fnb.co.za absa.co.za absa.africa standardbank.co.za standardbank.com nedbank.co.za
    capitecbank.co.za tymebank.co.za investec.com stanbicbank.co.ke stanbicibtcbank.com gtbank.com
    accessbankplc.com zenithbank.com ubagroup.com firstbanknigeria.com kuda.com equitybank.co.ke
    equitybankgroup.com kcbgroup.com co-opbank.co.ke ncbagroup.com ecobank.com hsbc.com.tr
    fibabanka.com.tr sekerbank.com.tr albaraka.com.tr turkiyefinans.com.tr odeabank.com.tr
    telebank.co.il almubasher.com.sa alahlionline.com sabb.com alfransi.com.sa anb.com.sa
    riyadonline.com alahlynet.com.eg hsbc.com.eg hsbc.com.qa hsbc.com.bh nedsecure.co.za
    africanbank.co.za wemabank.com fcmb.com hsbc.co.mu`,
  japan: `
    mufg.jp smbc.co.jp smbc-card.com smbcnikko.co.jp mizuhobank.co.jp mizuho-fg.co.jp mizuho-sc.com
    resonabank.co.jp resona-gr.co.jp resona-tb.co.jp saitamaresona.co.jp rakuten-bank.co.jp
    rakuten-sec.co.jp jp-bank.japanpost.jp netbk.co.jp sbisec.co.jp sonybank.jp sonybank.net
    aeonbank.co.jp sevenbank.co.jp jibunbank.co.jp paypay-bank.co.jp minna-no-ginko.com smtb.jp
    sbishinseibank.co.jp shinseibank.com aozorabank.co.jp lawsonbank.jp gmo-aozora.com monex.co.jp
    matsui.co.jp nomura.co.jp daiwa.jp fukuokabank.co.jp chibabank.co.jp boy.co.jp
    shizuokabank.co.jp joyobank.co.jp kyotobank.co.jp hokuyobank.co.jp hokkaidobank.co.jp
    77bank.co.jp ashikagabank.co.jp gunmabank.co.jp hirogin.co.jp iyobank.co.jp juroku.co.jp
    nishigin.co.jp ncbank.co.jp kagin.co.jp higobank.co.jp chugin.co.jp hyakugo.co.jp
    nantobank.co.jp ikedasenshu-bank.co.jp rokinbank.or.jp rokin.or.jp jabank.org shinkin.co.jp
    japannetbank.co.jp hsbc.co.jp`,
  chinaHongKongTaiwanMacau: `
    icbc.com.cn icbc-ltd.com icbcasia.com ccb.com ccb.cn boc.cn bankofchina.com bochk.com
    abchina.com abchina.com.cn 95599.cn bankcomm.com bankcomm.cn psbc.com cmbchina.com
    cmbwinglungbank.com spdb.com.cn cib.com.cn citicbank.com cncbinternational.com cmbc.com.cn
    cebbank.com cgbchina.com.cn hxb.com.cn bankofbeijing.com.cn bosc.cn webank.com mybank.cn
    cbhb.com.cn czbank.com hangseng.com hsbc.com.hk hsbc.com.cn hkbea.com sc.com dbs.com.hk
    citibank.com.hk za.group mox.com livibank.com airstarbank.com ctbcbank.com cathaybk.com.tw
    esunbank.com esunbank.com.tw fubon.com taipeifubon.com.tw bot.com.tw landbank.com.tw
    tcb-bank.com.tw firstbank.com.tw hncb.com.tw megabank.com.tw sinopac.com taishinbank.com.tw
    ipost.post.gov.tw richart.tw bnu.com.mo ccb.com.cn 95559.com.cn ecitic.com
    hkbea-cyberbanking.com dahsing.com ncb.com.hk shacombank.com.hk standardchartered.com
    standardchartered.com.hk hsbc.com.tw yuantabank.com.tw ubot.com.tw scsb.com.tw
    hsbc.com.mo pingan.com pingan.com.cn`,
  korea: `
    kbstar.com kbcard.com kbfg.com shinhan.com shinhancard.com wooribank.com wooricard.com hanabank.com
    kebhana.com nhbank.com nonghyup.com ibk.co.kr kakaobank.com kbanknow.com tossbank.com toss.im
    citibank.co.kr standardchartered.co.kr epostbank.go.kr busanbank.co.kr knbank.co.kr dgb.co.kr
    imbank.co.kr kjbank.com jbbank.co.kr e-jejubank.com suhyup-bank.com kfcc.co.kr cu.co.kr
    samsungcard.com hyundaicard.com kdb.co.kr`,
  southAsia: `
    sbi sbi.co.in onlinesbi.com hdfcbank.com hdfc.com icicibank.com axisbank.com axisbank.co.in
    kotak.com idfcfirstbank.com indusind.com yesbank.in yesbank.co.in pnbindia.in netpnb.com
    bankofbaroda.in bankofbaroda.com bankofindia.co.in canarabank.com canarabank.in
    unionbankofindia.co.in unionbankonline.co.in idbibank.in idbi.com iob.in indianbank.in
    centralbankofindia.co.in federalbank.co.in rblbank.com bandhanbank.com aubank.in dbs.com.in
    hsbc.co.in citibank.co.in paytmbank.com hbl.com ubldigital.com ubl.com.pk mcb.com.pk
    meezanbank.com bankalfalah.com nbp.com.pk dutchbanglabank.com bracbank.com islamibankbd.com
    thecitybank.com sonalibank.com.bd combank.lk combank.net boc.lk sampath.lk hnb.lk hnb.net
    nabilbank.com bobibanking.com idbibank.co.in iobnet.co.in indianbank.net.in centralbank.net.in
    ucobank.com ucoebanking.com mahaconnect.in fednetbank.com southindianbank.com kvb.co.in hsbc.lk
    hsbc.com.bd sbicard.com`,
  southeastAsia: `
    dbs.com dbs.com.sg posb.com.sg ocbc.com ocbc.com.sg uob.com.sg uobgroup.com trustbank.sg
    gxs.com.sg hsbc.com.sg citibank.com.sg maybank.com maybank2u.com.my maybank2u.com.sg cimb.com
    cimb.com.my cimbclicks.com.my pbebank.com publicbank.com.my rhbgroup.com hlb.com.my
    hongleongconnect.my ambank.com.my ambankgroup.com bankislam.com bankislam.com.my
    bankrakyat.com.my mybsn.com.my uob.com.my ocbc.com.my hsbc.com.my affinbank.com.my
    kasikornbank.com kbank.com scb.co.th bangkokbank.com krungthai.com ktb.co.th krungsri.com
    ttbbank.com gsb.or.th uob.co.th bca.co.id klikbca.com bankmandiri.co.id bri.co.id bni.co.id
    btn.co.id cimbniaga.co.id danamon.co.id permatabank.com jago.com ocbc.id uob.co.id
    bankbsi.co.id seabank.co.id bdo.com.ph bpi.com.ph metrobank.com.ph landbank.com unionbankph.com
    securitybank.com rcbc.com pnb.com.ph chinabank.ph gcash.com maya.ph vietcombank.com.vn
    techcombank.com techcombank.com.vn bidv.com.vn vietinbank.vn agribank.com.vn acb.com.vn
    mbbank.com.vn vpbank.com.vn tpb.vn sacombank.com.vn sacombank.com vib.com.vn ababank.com
    acledabank.com.kh kbzbank.com dbs.id kasikornbankgroup.com scbeasy.com krungsrionline.com
    ktbnetbank.com ttbdirect.com bankislam.biz amonline.com.my alliancebank.com.my
    allianceonline.com.my agrobank.com.my cimbclicks.co.id permatanet.com maybank.co.id
    ocbcnisp.com jenius.com btpn.com hsbc.co.id hsbc.com.ph hsbc.com.vn metrobankdirect.com
    lbpiaccess.com rcbconlinebanking.com eastwestbanker.com psbank.com.ph hdbank.com.vn shb.com.vn
    ocb.com.vn msb.com.vn eximbank.com.vn`,
  australiaAndNewZealand: `
    commbank.com.au netbank.com.au westpac.com.au westpac.co.nz nab.com.au anz.com anz.com.au
    anz.co.nz ing.com.au bankwest.com.au stgeorge.com.au bankofmelbourne.com.au banksa.com.au
    macquarie.com macquarie.com.au bendigobank.com.au suncorpbank.com.au boq.com.au ubank.com.au
    up.com.au mebank.com.au amp.com.au hsbc.com.au greatsouthernbank.com.au bankaust.com.au
    beyondbank.com.au peopleschoice.com.au asb.co.nz bnz.co.nz kiwibank.co.nz tsb.co.nz
    co-operativebank.co.nz heartland.co.nz asbbank.co.nz newcastlepermanent.com.au imb.com.au
    citibank.com.au rabobank.com.au rabobank.co.nz virginmoney.com.au hsbc.co.nz`,
};

const MAX_LABELS = 5;

/** Every listed domain a browser can be at for its window to count as a bank's. */
export const BANK_PAGE_DOMAINS: ReadonlySet<string> = new Set([
  ...CANONICAL_BANKING_DOMAINS,
  ...Object.values(BANKING_SITES_BY_REGION).flatMap((names) => names.trim().split(/\s+/)),
]);

/**
 * Names that say what they are. The local savings and cooperative banks of the German-speaking
 * countries (`sparkasse-bochum.de`, `vrbank-*.de`, `ksk-*.de`, `psd-*.de`) are too many to list.
 * PSD is a kind of picture file, too (`psd-tutorials.de`).
 */
const BANK_LABEL_RE =
  /(?:^|[.-])(?:e-?|net|online|internet)?(?:bank|banking)(?:[.-]|$)|(?:^|[.-])(?:creditunion|(?:kreis|stadt)?sparkasse|sparda|volksbank|vrbank|raiffeisenbank)(?:[.-]|$)|(?:^|\.)(?:ksk|spk|psd(?!-(?:convert|datei|design|download|editor|file|graphic|mock-?up|online|template|tutorial|viewer|vorlage|web)))-[a-z-]+\.de$/i;

/** Banks that hold no money (`food-bank.org`, `question-bank.example`), and days off for all. */
const NOT_MONEY_BANK_RE =
  /(?:^|[.-])(?:(?:blood|bone|book|cell|clothing|cloud|data|diaper|egg|exam|eye|food|gene|idea|image|item|job|left|memory|milk|north|organ|photo|phrase|piggy|power|question|quiz|right|river|sand|seed|snow|south|sperm|test|time|tissue|tool|toy|video|west|word)-banks?|bank-holidays?)(?=[.-]|$)/gi;

/** The names under which `host` may be listed: itself and every shorter one it ends in. */
function* endingsOf(host: string): Generator<string> {
  // Only the last few labels can be a listed name, however many a hostile host holds.
  let start = host.length;
  for (let labels = 0; labels < MAX_LABELS && start > 0; labels += 1) {
    const dot = host.lastIndexOf(".", start - 2);
    start = dot + 1;
    yield host.slice(start);
  }
}

/** The listed domain that `host` is or lies under. */
function listedDomainOf(host: string): string | undefined {
  for (const name of endingsOf(host)) if (BANK_PAGE_DOMAINS.has(name)) return name;
  return undefined;
}

/**
 * True for the host of a bank's page. Pass `text` when the name was picked out of it, as from a
 * toolbar that may name files as well (`bank.py` in the title of a tab).
 */
export function isBankPageHost(rawHost: string, text = `https://${rawHost}`): boolean {
  const host = trimTrailingDots(rawHost.trim().toLowerCase());
  if (!host) return false;
  const listed = listedDomainOf(host);
  if (listed !== undefined && !isPublicNonBankingSubdomainOf(host, listed)) return true;
  return !isFileName(host, text) && BANK_LABEL_RE.test(host.replace(NOT_MONEY_BANK_RE, ""));
}

/** Whether a browser that is at `address` shows a bank. */
export function isBankPage(address: string): boolean {
  const host = extractHostnameFromUrlLike(address);
  return host !== null && isBankPageHost(host, address);
}
