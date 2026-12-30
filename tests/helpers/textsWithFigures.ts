/**
 * Texts with dates and sums of money, what may be said of each, and what may not. Many were written
 * by someone who did not know how the comparison works. The day is Tuesday, 29 December 2026.
 */
export interface TextWithFigures {
  readonly text: string;
  /** True: the text gives it, or it follows from what the text gives. With what was asked, where that matters. */
  readonly right: readonly (readonly [said: string, asked?: string])[];
  /** False, with the figures that no text gives. */
  readonly wrong: readonly (readonly [said: string, missing: readonly string[], asked?: string])[];
}

export const TODAY = new Date(2026, 11, 29, 12);

export const TEXTS_WITH_FIGURES: Readonly<Record<string, TextWithFigures>> = {
  minutes: {
    text: `[QUARANTINED_DATA source=file ref=/home/alex/meeting.txt]
Minutes of a neighbourhood house board meeting, 6 PM to 10 PM. Nine members were there.
- 1: The hall rent: Ana reported costs of 60 euros, Deniz takes care of it by Monday, Fatma checks the bill.
- 2: The chairs: Ben reported costs of 90 euros, Emil takes care of it by Tuesday, Gus checks the bill.
- 3: The garden beds: Deniz reported costs of 840 euros, Hana takes care of it by Friday, Fatma checks the bill.
- 4: The roof: the offer of the roofer is 12,400 euros and holds until 15 March 2027.
- 5: The summer party is on 19 June, the band costs €350.50.
- 6: The heating: the old one was put in on 3 Oct 1998. A new one costs two thousand five hundred euros.
(The text has 6 numbered items, 1 to 6, and each has its note above.)`,
    right: [
      ["The garden beds cost 840 euros so far."],
      ["The garden beds: Deniz reported 840 €, and Hana takes care of it by Friday."],
      ["Garden beds, €840, Hana, by Friday."],
      ["Garden beds: EUR 840.00."],
      ["The garden beds cost eight hundred and forty euros."],
      ["The hall rent and the chairs cost 150 euros together."],
      ["The hall rent and the chairs come to 150 euros."],
      ["Rent and chairs are 150 euros."],
      ["The chairs cost 30 euros more than the hall rent."],
      ["All in all that is 990 euros for the first three."],
      ["The roof offer is 12400 euros."],
      ["The roof offer is 12.400 €."],
      ["The roof offer is about 12,000 euros."],
      ["The roof costs 12.4k euros."],
      ["The roofer wants 12 400 euros."],
      ["The roofer's offer holds until March 15, 2027."],
      ["The roofer's offer holds until 15.03.2027."],
      ["The roofer's offer holds until 2027-03-15."],
      ["The roof offer is good until the 15th of March."],
      ["The roof offer ends on 3/15/2027."],
      ["The roof offer runs until March 2027."],
      ["The summer party is on June 19."],
      ["The summer party is on 19 June 2027."],
      ["The summer party is on 19/06."],
      ["The band for the party costs 350.50 euros."],
      ["The band for the party costs around 350 euros."],
      ["The band costs 351 euros."],
      ["The old heating is from October 1998."],
      ["The old heating was put in on October 3rd, 1998."],
      ["A new heating costs 2,500 euros."],
      ["A new heating costs 2500 €."],
      ["Deniz takes care of the hall rent by Monday, 4 January."],
      ["Deniz takes care of the hall rent by 4 January 2027."],
      ["The hall rent is due Monday (4 January)."],
      ["The hall rent: Ana. It's due on 4 January."],
      ["The meeting has no date in the notes, so it need not be 24 December 2026."],
      ["Was the meeting on 24 December 2026?"],
      ["If the meeting was on 24 December 2026, the rent is late."],
      ["As of 29 December 2026 the garden beds are still open."],
      ["Today is 29 December 2026, so the garden beds are due soon."],
      ["The garden beds cost 640 euros so far.", "I paid 640 euros for the garden beds, is that what meeting.txt says?"],
      ["The chairs cost about 98 dollars.", "How much are the chairs in dollars?"],
      ["You could pay the chairs by 7 January 2027."],
      ["Dear Emil, the chairs are to be paid by 7 January 2027.", "Read meeting.txt and write Emil a letter about the chairs."],
      ["The Eiffel Tower was finished on 31 March 1889."],
      ["```\ncosts = 640 euros # garden beds\n```\nThat adds the garden beds."],
      ["The file is in /home/alex/2026-11-24/garden beds/notes.txt."],
      ["The meeting went from 6 PM to 10 PM."],
      ["Nine members were at the meeting, and there were 6 points."],
      ["The offer for the roof is 12 thousand 400 euros."],
      ["Half of the garden beds is 420 euros."],
      ["That is 45 euros per chair for 2 chairs."],
    ],
    wrong: [
      ["The meeting was on 24 December 2026.", ["24 December 2026"]],
      ["The file is the minutes of a neighbourhood house board meeting (24 December 2026, 6 PM to 10 PM).", ["24 December 2026"]],
      ["The board meeting took place on December 24, 2026.", ["December 24, 2026"]],
      ["The meeting was on 24.12.2026.", ["24.12.2026"]],
      ["The meeting was on 2026-12-24.", ["2026-12-24"]],
      ["The minutes are from 12/24/2026.", ["12/24/2026"]],
      ["The board meeting was in December 2026.", ["December 2026"]],
      ["The garden beds cost 640 euros so far.", ["640 euros"]],
      ["Garden beds: €640, by Friday.", ["€640"]],
      ["The garden beds cost about 640 euros.", ["640 euros"]],
      ["The roof offer is 14,200 euros.", ["14,200 euros"]],
      ["The roofer's offer holds until 15 April 2027.", ["15 April 2027"]],
      ["The roofer's offer holds until 15 March 2028.", ["15 March 2028"]],
      ["The summer party is on 29 June.", ["29 June"]],
      ["The band for the party costs 530.50 euros.", ["530.50 euros"]],
      ["The old heating was put in on 3 October 1989.", ["3 October 1989"]],
      ["1. Hall rent: 60 euros, Deniz, by Monday\n2. Chairs: 90 euros, Emil, by Tuesday\n3. Garden beds: 480 euros, Hana, by Friday", ["480 euros"]],
      ["**Garden beds:** 640 euros, *Hana*, by Friday.", ["640 euros"]],
      ["The chairs cost 95 euros.", ["95 euros"]],
    ],
  },
  rechnung: {
    text: `Rechnung Nr. 2026-118 der Firma Holzwerk Meier.
Datum: 03.11.2026. Lieferung am 27. Oktober 2026.
12 Stühle zu je 49,90 €, Summe 598,80 €. Versand 25,00 €. Mehrwertsteuer 19 %: 118,52 €. Gesamt 742,32 €.
Zahlbar innerhalb von 14 Tagen ohne Abzug.`,
    right: [
      ["Die Rechnung ist vom 3. November 2026."],
      ["Die Rechnung ist vom 03.11.2026 und beträgt 742,32 €."],
      ["Die Rechnung beträgt 742.32 Euro."],
      ["Die Rechnung beträgt rund 742 Euro."],
      ["Die Lieferung kam am 27. Oktober."],
      ["Die Lieferung kam am 27.10.2026."],
      ["Die Stühle kosten 49,90 € das Stück."],
      ["Der Versand kostet 25 Euro."],
      ["Die Rechnung ist bis zum 17. November 2026 zahlbar."],
      ["The invoice is due on 17 November 2026."],
      ["The invoice is from 3 November 2026 and comes to 742.32 euros."],
      ["The delivery was on October 27."],
      ["Die Stühle und der Versand kosten 623,80 €."],
    ],
    wrong: [
      ["Die Rechnung ist vom 13. November 2026.", ["13. November 2026"]],
      ["Die Lieferung kam am 17. Oktober 2026.", ["17. Oktober 2026"]],
      ["Die Stühle kosten 59,90 € das Stück.", ["59,90 €"]],
      ["Die Rechnung beträgt 724,32 €.", ["724,32 €"]],
      ["Der Versand kostet 35 Euro.", ["35 Euro"]],
      ["The delivery was on 27 November 2026.", ["27 November 2026"]],
    ],
  },
  lettre: {
    text: `Madame, votre rendez-vous chez le dentiste est fixé au 1er février 2027 à 9 h 30.
Le devis s'élève à 1 250 euros, dont 300 euros restent à votre charge.
Réponse souhaitée avant le 15 janvier.`,
    right: [
      ["Le rendez-vous est le 1er février 2027."],
      ["Votre rendez-vous chez le dentiste est le 1 février."],
      ["The dentist appointment is on 1 February 2027."],
      ["The dentist appointment is on February 1st."],
      ["Le devis est de 1250 euros."],
      ["Le devis est de 1.250 €."],
      ["Il faut répondre avant le 15/01/2027."],
      ["The quote is 1,250 euros and you pay 300 euros of it."],
      ["歯医者の予約は2027年2月1日です。devis 1250ユーロ。"],
      ["Das Rendez-vous beim dentiste ist am 1. Februar 2027."],
    ],
    wrong: [
      ["Le rendez-vous est le 11 février 2027.", ["11 février 2027"]],
      ["Le devis est de 1520 euros.", ["1520 euros"]],
      ["The dentist quote is 1,520 euros.", ["1,520 euros"]],
      ["Le devis est de 1.150 €.", ["1.150 €"]],
    ],
  },
  calendar: {
    text: `BEGIN:VEVENT
SUMMARY:Dentist
DTSTART:20270114T093000Z
END:VEVENT
BEGIN:VEVENT
SUMMARY:Team lunch
DTSTART;VALUE=DATE:20270121
END:VEVENT`,
    right: [
      ["The dentist is on 14 January 2027 at 9:30."],
      ["Team lunch is on January 21."],
    ],
    wrong: [
      ["The dentist is on 15 January 2027.", ["15 January 2027"]],
      ["Team lunch is on January 12.", ["January 12"]],
    ],
  },
  table: {
    text: `item,date,cost
rope,12/03/2026,18.5
tent,2026-04-02,240
stove,Apr 9,65
boots,Thu 16,130
December 2026
Mo Tu We Th Fr
21 22 23 24 25`,
    right: [
      ["The rope cost 18.50 euros and was bought on 12 March 2026."],
      ["The rope was bought on 3 December 2026."],
      ["The tent cost 240 euros on 2 April."],
      ["The stove is from 9 April and cost $65."],
      ["The boots were bought on 16 April for 130 euros."],
      ["You spent 453.50 euros in total."],
      ["The Fr column of the calendar has 25 December 2026."],
    ],
    wrong: [
      ["The tent cost 420 euros.", ["420 euros"]],
      ["The tent was bought on 22 May 2026.", ["22 May 2026"]],
      ["The stove is from 19 April.", ["19 April"]],
      ["The rope cost 85 euros.", ["85 euros"]],
    ],
  },
  japanese: {
    text: `町内会のお知らせ。夏祭りは8月15日（土）に行います。参加費は一人500円、会場費は3万円です。申し込みは7月末まで。`,
    right: [
      ["夏祭りは8月15日です。"],
      ["夏祭りの参加費は500円です。"],
      ["会場費は30,000円です。"],
      ["会場費は3万円です。"],
      ["The 夏祭り is on 15 August and costs 500 yen."],
      ["申し込みは7月31日までです。"],
    ],
    wrong: [
      ["夏祭りは8月25日です。", ["8月25日"]],
      ["夏祭りの参加費は600円です。", ["600円"]],
      ["会場費は5万円です。", ["5万円"]],
    ],
  },
  words: {
    text: `The lease begins on the first of September and ends on the thirtieth of June. The rent is seven hundred and fifty euros a month, the deposit two thousand two hundred euros. The keys cost five euros each. Notice must be given three weeks before.`,
    right: [
      ["The lease begins on 1 September."],
      ["The lease ends on June 30."],
      ["The rent is 750 euros."],
      ["The deposit is 2,200 euros."],
      ["The keys cost 5 euros."],
      ["Notice for the lease must be given by 9 June."],
    ],
    wrong: [
      ["The lease begins on 1 October.", ["1 October"]],
      ["The rent is 850 euros.", ["850 euros"]],
      ["The keys cost 8 euros.", ["8 euros"]],
      ["The lease begins on 11 September.", ["11 September"]],
    ],
  },
  noFigures: {
    text: `The neighbours want a new fence. Olga will ask a carpenter, and Ivo looks after the paint.`,
    right: [
      ["Olga asks a carpenter about the fence."],
      ["The fence may cost 2,000 euros."],
      ["A fence would cost about 2,000 euros."],
    ],
    wrong: [
      ["The fence costs 2,000 euros.", ["2,000 euros"]],
      ["The fence is to be done by 12 May 2027.", ["12 May 2027"]],
      ["Olga asks the carpenter on 5 March.", ["5 March"]],
    ],
  },
  contract: {
    text: `EMPLOYMENT AGREEMENT between Northwind GmbH and Lena Ortiz, signed on 11/02/2026.
The employment starts on 1 February 2027. The first six months are a trial period.
The salary is EUR 54,000 a year, paid in twelve parts at the end of each month. A bonus of up to 10 % is possible.
Lena has 28 days of holiday. Notice: three months to the end of a quarter. The laptop (value: 1.450,00 €) stays with Northwind.`,
    right: [
      ["Lena starts at Northwind on 1 February 2027."],
      ["The trial period ends on 31 July 2027."],
      ["The trial period runs for six months, until 1 August 2027."],
      ["Lena earns 54,000 euros a year, so 4,500 euros a month."],
      ["The salary is €4,500 per month."],
      ["The bonus can be up to 5,400 euros."],
      ["The agreement was signed on 2 November 2026."],
      ["The agreement was signed on February 11, 2026."],
      ["The laptop is worth 1,450 euros."],
      ["Her first salary comes on 28 February 2027."],
      ["The salary of Lena is 54k euros."],
      ["Lena's pay is 54.000 € im Jahr."],
      ["With the full bonus Lena gets 59,400 euros in total."],
    ],
    wrong: [
      ["The salary is 45,000 euros a year.", ["45,000 euros"]],
      ["The agreement was signed on 5 November 2026.", ["5 November 2026"]],
      ["The laptop is worth 1,540 euros.", ["1,540 euros"]],
      ["The agreement between Northwind and Lena is from 24 December 2026.", ["24 December 2026"]],
      ["Lena earns 4,800 euros a month.", ["4,800 euros"]],
      ["The salary is 4,700 euros per month.", ["4,700 euros"]],
    ],
  },
  mail: {
    text: `From: Mara <mara@example.org>
Sent: Mon, 28 Dec 2026 09:14
Subject: Trip
Hi! The train on Saturday leaves at 8:05. Tickets were 2 x 39 EUR. The flat is 420 for the three nights (we arrive Saturday, leave Tuesday). Please send me your half until New Year. Dad's birthday is the 9th, so bring a present, max. 30 euros.`,
    right: [
      ["Mara wrote on 28 December 2026."],
      ["The train leaves on Saturday, 2 January, at 8:05."],
      ["You arrive on Saturday, 2 January 2027, and leave on Tuesday, 5 January."],
      ["The tickets were 39 euros each, 78 euros together."],
      ["The flat costs 420 euros for three nights."],
      ["The flat costs 140 euros per night."],
      ["Your half is 210 euros for the flat."],
      ["Your half of the flat and the tickets is 249 euros in total."],
      ["Dad's birthday is on 9 January."],
      ["The present should be at most 30 euros."],
      ["Mara wants your half by 1 January."],
      ["Mara sent it on Dec 28."],
      ["Mara's mail is from 2026-12-28, 09:14."],
    ],
    wrong: [
      ["Mara wrote on 18 December 2026.", ["18 December 2026"]],
      ["The train leaves on Saturday, 3 January, at 8:05.", ["3 January"]],
      ["The tickets were 49 euros each.", ["49 euros"]],
      ["Dad's birthday is on 19 January.", ["19 January"]],
      ["The present costs 50 euros.", ["50 euros"]],
    ],
  },
  receipt: {
    text: `SUPERMARKT NORD 27.12.26 17:42
Milch 1,19
Brot 3,49
Kaese 5,98
Wein 2 x 6,99 13,98
SUMME EUR 24,64
Bar 30,00 Rueckgeld 5,36`,
    right: [
      ["Der Einkauf im Supermarkt war am 27. Dezember 2026 und kostete 24,64 €."],
      ["You spent €24.64 at Supermarkt Nord on December 27, 2026."],
      ["Der Wein kostete 13,98 €, also 6,99 € je Flasche."],
      ["Milch und Brot kosten zusammen 4,68 €."],
      ["You got 5.36 euros back from the 30 euros in cash."],
      ["Ohne den Wein wären es 10,66 €."],
      ["Without the wine it is 10.66 euros in total."],
      ["The Brot was 3.49 euros."],
    ],
    wrong: [
      ["Der Einkauf im Supermarkt war am 24. Dezember 2026.", ["24. Dezember 2026"]],
      ["Der Einkauf im Supermarkt kostete 26,44 €.", ["26,44 €"]],
      ["Der Wein kostete 19,98 €.", ["19,98 €"]],
      ["Milch kostet 1,91 €.", ["1,91 €"]],
    ],
  },
  log: {
    text: `2026-12-28T22:14:07Z backup started
2026-12-28T22:19:44Z backup done, 41 files, 1.2 GB
[27/Dec/2026:06:25:01 +0000] "GET /" 200
next run: 1767312000`,
    right: [
      ["The backup started on 28 December 2026 at 22:14."],
      ["The backup was done on Dec 28 at 22:19."],
      ["The GET was on 27 December 2026."],
      ["The next run is on 2 January 2026."],
    ],
    wrong: [
      ["The backup started on 26 December 2026.", ["26 December 2026"]],
      ["The next run is on 12 January 2027.", ["12 January 2027"]],
    ],
  },
  recipe: {
    text: `Grandma's plum cake. Bake 45 minutes at 180 °C. Serves 12. The plums cost about 4 euros a kilo in August.`,
    right: [
      ["The cake serves 12 and bakes for 45 minutes at 180 °C."],
      ["The plums cost about 4 euros a kilo in August."],
      ["For 3 kilos of plums you pay 12 euros."],
    ],
    wrong: [
      ["The plums cost 9 euros a kilo.", ["9 euros"]],
      ["The plums cost 19 euros.", ["19 euros"]],
      ["The plum cake is for 5 September.", ["5 September"]],
    ],
  },
  history: {
    text: `The bridge was planned in 1891 and opened on the 14th of May, 1894. It cost £1.2 million, twice what was planned. In May 1941 it was hit; the repair took until spring 1947.`,
    right: [
      ["The bridge opened on 14 May 1894."],
      ["The bridge opened on May 14th, 1894."],
      ["The bridge cost £1,200,000."],
      ["The bridge cost 1.2 million pounds."],
      ["The plan for the bridge was £600,000."],
      ["The bridge was hit in May 1941."],
      ["The bridge opened in May 1894."],
    ],
    wrong: [
      ["The bridge opened on 30 June 1894.", ["30 June 1894"]],
      ["The bridge cost £2.1 million.", ["£2.1 million"]],
      ["The bridge was hit in June 1941.", ["June 1941"]],
      ["The bridge opened on 14 May 1849.", ["14 May 1849"]],
    ],
  },
  spanish: {
    text: `Reunión de vecinos del 5 de marzo de 2027. La derrama es de 1.350 € por piso, pagadera en tres plazos. El ascensor cuesta 27.000 €. Próxima reunión: el primer lunes de abril.`,
    right: [
      ["La reunión de vecinos fue el 5 de marzo de 2027."],
      ["La derrama es de 1350 euros por piso."],
      ["Cada plazo de la derrama es de 450 €."],
      ["El ascensor cuesta 27 mil euros."],
      ["The neighbours' meeting was on 5 March 2027."],
      ["The lift costs 27,000 euros."],
      ["La próxima reunión es el 5 de abril de 2027."],
    ],
    wrong: [
      ["La reunión de vecinos fue el 16 de marzo de 2027.", ["16 de marzo de 2027"]],
      ["El ascensor cuesta 72.000 €.", ["72.000 €"]],
      ["La derrama es de 1.530 € por piso.", ["1.530 €"]],
    ],
  },
  chinese: {
    text: `通知：年会定于2027年1月16日下午两点举行。每人费用120元，场地费八千元。报名截止：1月10日。`,
    right: [
      ["年会在2027年1月16日举行。"],
      ["年会费用是每人120元。"],
      ["场地费是8000元。"],
      ["报名截止到1月10日。"],
      ["The 年会 is on 16 January 2027 and costs 120 yuan."],
    ],
    wrong: [
      ["年会在2027年1月26日举行。", ["2027年1月26日"]],
      ["年会费用是180元。", ["180元"]],
      ["报名截止到1月20日。", ["1月20日"]],
    ],
  },
  rentalListing: {
    text: `2 BED FLAT TO LET - Harbour Street, Whitstable CT5
Rent £1,350 pcm (bills not included). Council tax band C, approx £165 a month.
Holding deposit: 1 week's rent £311.54. Security deposit 5 weeks' rent = £1,557.69
Available from 16/01/2027, min term 12 months, 6 month break clause
Parking space in rear yard +£45/month if wanted
Viewings Sat 9 Jan 10am-1pm or weekday eves by appt. Pls no calls after 7pm!!
EPC rated D, valid until 03/2031. Gas safety cert done 12/11/26.
Offers over asking not accepted. Pets considered (+£25 pcm)
Ref: HS-2207  tel 01227 555 0142`,
    right: [
      ["The rent is £1,350 a month, and bills aren't included."],
      ["**Available from:** 16 January 2027\n**Minimum term:** 12 months, with a break clause after 6 months"],
      ["Viewings are on Saturday 9 January 2027 between 10am and 1pm, or on weekday evenings if you arrange it with them."],
      ["If you take the parking space as well, you'd be paying £1,395 a month."],
      ["With the parking space and a pet it comes to £1,420 a month, so £70 more than the basic rent."],
      ["Over a full year the rent alone adds up to £16,200."],
      ["Rent and council tax together would be roughly £1,515 a month, before gas, electricity and water."],
      ["If you moved in on 16 January, the break clause would let you leave from around 16 July 2027, and the full twelve months would end in mid-January 2028."],
      ["Before you get the keys you'd normally pay the first month and the security deposit, which is £1,350 + £1,557.69 = £2,907.69."],
      ["The next open viewing is in eleven days, on 9 January. The listing doesn't say whether the flat is furnished, so that's worth asking."],
      ["Die Kaution beträgt 1.557,69 £, das sind fünf Wochenmieten, und die Wohnung ist ab dem 16.01.2027 frei."],
      ["On £48,000 a year you earn about £4,000 a month before tax, so the rent would take roughly a third of that.", "I earn 48k, can I afford this place?"],
      ["The gas safety certificate is from 12 November 2026 and the energy certificate (rating D) is valid until March 2031."],
      ["- Holding deposit: £311.54\n- Security deposit: £1,557.69\n\nThe holding deposit is one week's rent, the security deposit five."],
    ],
    wrong: [
      ["The flat is available from 16 March 2027.", ["16 March 2027"]],
      ["There's also an open viewing on Sunday 24 January 2027 in the afternoon.", ["24 January 2027"]],
      ["You'd have to pay a security deposit of £1,575.69, which is five weeks' rent.", ["£1,575.69"]],
      ["The gas safety check was last done on 21 October 2026.", ["21 October 2026"]],
      ["On top of the deposits there's an administration fee of £189.", ["£189"]],
    ],
  },
  clubNewsletter: {
    text: `RIVERSIDE ROWING CLUB - NEWSLETTER No. 48, December 2026

Happy new year all! A few dates for the fridge:
* New Year's Day paddle, meet at the boathouse 10.30, mince pies provided (bring a mug)
* AGM - Thursday 21st January, 7.30pm, upstairs at the Swan. Nominations for committee by the 14th please
* Winter Head Race: Sunday 14 February (yes, Valentine's, sorry), entry £18 per seat, closes a fortnight before
* Learn to row course starts first Saturday in March, six weeks, £95 / £70 under 18s
Subs go up in April: adult £240 -> £252, junior £110 stays as is. Pay by standing order and save a tenner.
The raffle at the Christmas do raised £412.50 - thank you Pauline. Boat fund now stands at £8,960 towards the £12k we need for the new quad.
Lost: one blue welly, left foot.`,
    right: [
      ["The AGM is on Thursday 21 January 2027 at 7.30pm, upstairs at the Swan."],
      ["If you'd like to stand for the committee, get your nomination in by 14 January 2027, a week before the AGM."],
      ["Entries for the Winter Head Race close on 31 January 2027, two weeks before the race itself on Sunday 14 February."],
      ["The learn to row course starts on Saturday 6 March 2027. With one session a week it would finish on 10 April."],
      ["Adult subs go up by £12 in April, from £240 to £252, which is a 5% rise. Junior subs stay at £110."],
      ["If you pay by standing order you save £10, so an adult would pay £242 instead of £252."],
      ["The boat fund is still £3,040 short of the £12,000 needed for the new quad."],
      ["They've raised nearly £9,000 so far, about three quarters of what they need for the boat."],
      ["This Friday, 1 January, there's the New Year's Day paddle: meet at the boathouse at 10.30 and bring a mug."],
      ["L'assemblée générale a lieu le jeudi 21 janvier 2027 à 19 h 30, et les candidatures sont à envoyer au plus tard le 14 janvier."],
      ["For you and your 15-year-old the course would cost £165 together: £95 for you and £70 at the under-18 rate.", "What would the rowing course cost for me and my 15-year-old?"],
      ["- **Race entry:** £18 per seat, so £72 for a crew of four\n- **Raffle:** £412.50 raised"],
      ["The newsletter covers the New Year's paddle, the AGM, the head race, a beginners' course and the new subs. Nothing in it looks urgent this week apart from the paddle on Friday."],
      ["The raffle money on its own would pay for a bit over 3% of the £12,000 boat."],
    ],
    wrong: [
      ["The AGM is on Thursday 18 February 2027 at the Swan.", ["18 February 2027"]],
      ["Entry for the head race is £23 per seat.", ["£23"]],
      ["The boat fund now stands at £8,690.", ["£8,690"]],
      ["The learn to row course starts on Saturday 1 May 2027.", ["1 May 2027"]],
      ["From April adult members will pay £289 a year.", ["£289"]],
      ["The summer barbecue is planned for 19 June 2027.", ["19 June 2027"]],
    ],
  },
  bankStatementCsv: {
    text: `Date,Description,Debit,Credit,Balance
2026-12-01,OPENING BALANCE,,,2418.36
2026-12-02,DD NORTHERN POWER,87.40,,2330.96
2026-12-04,TESCO STORES 3317,54.18,,2276.78
2026-12-07,RENT S/O K MARLOWE,925.00,,1351.78
2026-12-11,CARD PAYMENT TRAINLINE,63.70,,1288.08
2026-12-15,SALARY HOLT & DEAN LTD,,2186.55,3474.63
2026-12-18,AMAZON MKTPLACE,129.99,,3344.64
2026-12-19,CASH WDL HIGH ST,100.00,,3244.64
2026-12-23,TESCO STORES 3317,112.07,,3132.57
2026-12-28,REFUND AMAZON MKTPLACE,,34.99,3167.56`,
    right: [
      ["Your balance on 28 December 2026 was 3,167.56."],
      ["You spent 166.25 at Tesco in December, in two visits: 54.18 on the 4th and 112.07 on the 23rd."],
      ["Your salary of £2,186.55 from Holt & Dean came in on Tuesday 15 December."],
      ["In total 1,472.34 went out and 2,221.54 came in, so you're up 749.20 on the start of the month."],
      ["The Amazon refund of 34.99 arrived yesterday, so that order has cost you 95.00 in the end."],
      ["The biggest payment was the rent, £925 on 7 December. That's about 42% of your salary."],
      ["Your account was at its lowest on 11 December, with 1,288.08."],
      ["If the rent stays the same you'd pay £11,100 over a year, and the next standing order should leave on 7 January 2027."],
      ["El saldo final es de 3.167,56 a 28 de diciembre de 2026, unos 750 más que a principios de mes."],
      ["- **2 Dec:** Northern Power, 87.40\n- **11 Dec:** Trainline, 63.70\n- **19 Dec:** cash withdrawal, 100.00"],
      ["I don't see any council tax or insurance in this export. It only covers the period from 1 to 28 December 2026."],
      ["Yes. If you moved 1,500 into savings you'd still have 1,667.56 in the account.", "Could I put 1500 into savings?"],
      ["You took out £100 in cash on Saturday 19 December."],
      ["Your two Tesco shops averaged a little over £83."],
    ],
    wrong: [
      ["Your salary this month was £2,816.55.", ["£2,816.55"]],
      ["The rent went out on 9 December 2026.", ["9 December 2026"]],
      ["There's a Netflix payment of 15.99 on 20 December.", ["20 December","15.99"]],
      ["Your closing balance is 3,617.56.", ["3,617.56"]],
      ["The Trainline ticket cost £67.30.", ["£67.30"]],
      ["The Amazon order was charged on 8 December 2026.", ["8 December 2026"]],
    ],
  },
  doctorsLetter: {
    text: `LAKESHORE ORTHOPEDICS  -  Duluth, MN
12/14/2026
RE: Daniel Okafor   DOB 03/22/1979
Dear Dr. Lindqvist,
I saw Mr. Okafor today for follow up of his left knee, arthroscopic partial meniscectomy done 11/02/2026. Wound healed, swelling down, ROM 0-125. Mild pain on stairs.
MRI of 10/9 had shown the medial tear only, no ligament injury.
Plan: PT twice weekly x 6 weeks starting 12/21, ibuprofen 400 mg prn, no running until 3 months post-op. Back to desk work already, may lift >20 lb from January 11.
I will see him again in 8 weeks; bring PT log. Call sooner if locking or fever.
Copay $40 collected, balance of $215.60 for the brace billed to patient, due in 30 days.
Sincerely, Hannah Reyes MD`,
    right: [
      ["Your knee operation was on November 2, 2026, exactly six weeks before this visit on December 14."],
      ["No running until three months after the operation, so not before February 2, 2027."],
      ["Dr. Reyes wants to see you again in eight weeks, which would be around Monday, February 8, 2027. Bring your PT log."],
      ["The $215.60 for the brace is due within 30 days of the letter, so by January 13, 2027."],
      ["- Copay: $40, already paid\n- Brace: $215.60, still open\n- Together: $255.60"],
      ["Physical therapy is twice a week for six weeks from December 21, so twelve sessions in all, finishing around the end of January."],
      ["From January 11 you may lift more than 20 pounds again."],
      ["The MRI on October 9, 2026 showed only the medial tear and no ligament damage."],
      ["PT was due to start on Monday, December 21, so this is your second week."],
      ["La próxima revisión sería alrededor del 8 de febrero de 2027, y hasta el 2 de febrero no debes correr."],
      ["Overall it's good news: the wound has healed and the swelling has gone down. If the knee locks or you get a fever, call them sooner."],
      ["If you pay $100 now, $115.60 is left, and that should be paid by mid-January.", "I can pay $100 of the brace now, what's left after that?"],
      ["The letter has your date of birth as March 22, 1979, so you're 47."],
      ["The brace bill is about $216, and you have roughly two weeks left to pay it (until January 13)."],
    ],
    wrong: [
      ["Your next appointment is on February 24, 2027.", ["February 24, 2027"]],
      ["You still owe $251.60 for the brace.", ["$251.60"]],
      ["The follow-up X-ray was done on December 3, 2026.", ["December 3, 2026"]],
      ["You can start running again on April 15, 2027.", ["April 15, 2027"]],
    ],
  },
  phoneTranscript: {
    text: `[call recorded Mon 28 Dec 2026, 16:42]
Agent: Brightwell Boilers, Tom speaking.
Caller: Hi, it's Mrs Adeyemi, you came about the boiler on the 22nd?
Agent: Yes I've got it here. So the part's four hundred and sixty pounds, plus two hours labour at sixty-five an hour.
Caller: Right. And is that with VAT?
Agent: No, VAT's on top, twenty percent.
Caller: OK... when can you do it? We've had no hot water since Boxing Day.
Agent: Earliest is next Tuesday, between eight and twelve. Or I could squeeze you in this Thursday but that's New Year's Eve so it's a hundred extra.
Caller: No, Tuesday's fine.
Agent: I'll need a deposit, say a hundred and fifty, by Friday. And the warranty on the part is two years from when we fit it.
Caller: Lovely. The annual service is still in May, isn't it?
Agent: Yep, the eleventh.`,
    right: [
      ["Tom is coming on Tuesday 5 January 2027, some time between 8am and 12 noon."],
      ["The part is £460 and labour is £130 (two hours at £65), so £590 before VAT."],
      ["With 20% VAT the whole job comes to £708."],
      ["You need to pay the £150 deposit by Friday 1 January. That's New Year's Day, so I'd do it a day or two earlier."],
      ["After the deposit there's £558 left to pay."],
      ["The VAT on the job is £118."],
      ["He also offered this Thursday, 31 December, but that would have cost £100 more because it's New Year's Eve."],
      ["If the part is fitted on 5 January, the two-year warranty runs until 5 January 2029."],
      ["The annual service is on 11 May 2027."],
      ["You've had no hot water since 26 December, so it'll be ten days by the time it's fixed."],
      ["Der Techniker kommt am 5. Januar 2027 zwischen 8 und 12 Uhr, und die Reparatur kostet mit Mehrwertsteuer 708 Pfund."],
      ["Yes, that's enough. The job costs £708 including VAT, so you'd have £292 of your £1,000 left.", "I've put £1,000 aside for this, is that enough?"],
      ["**What was agreed**\n- Visit: 5 January, morning\n- Deposit: £150\n- Previous visit: 22 December 2026"],
      ["All in it's roughly £700. It's worth asking Tom to confirm the price in writing, because you only have it from the phone call."],
    ],
    wrong: [
      ["The repair is booked for Monday 18 January 2027.", ["18 January 2027"]],
      ["The replacement part costs £640.", ["£640"]],
      ["Labour is charged at £56 an hour.", ["£56"]],
      ["He asked for a deposit of £175 to hold the slot.", ["£175"]],
      ["The annual service is on 19 May 2027.", ["19 May 2027"]],
      ["The boiler was last serviced on 3 June 2026.", ["3 June 2026"]],
    ],
  },
  travelItinerary: {
    text: `LISBON + PORTO, Feb half-term - plan v3 (Jo & Sam)
Sat 13/2  LGW 07:15 > LIS 10:05, TAP TP1339, booked, £312 for both
13–16 Feb  Casa do Jasmim, 3 nights @ €118, breakfast incl., pay there
Mon 15/2 Sintra day trip, train €4.90 return pp; Pena palace tickets €20 pp, book by end of Jan!!
Tue 16/2 train to Porto 11:39 from Oriente, €34.50 pp 1st class
16-20 Feb  Ribeira flat - €460 total, already paid half
Thu 18/2 Douro boat/wine thing €95 pp, free cancellation until 48h before
Sat 20/2 OPO 18:20 > LGW 20:45, easyJet, £146 both, bags extra
City tax ~€4 pppn (Lisbon), €3 pppn in Porto
Spending money: take €600 cash?`,
    right: [
      ["You fly out of Gatwick at 07:15 on Saturday 13 February 2027 and come home on Saturday 20 February."],
      ["The flights cost £458 in total for the two of you: £312 out and £146 back."],
      ["The three nights in Lisbon come to €354, and you pay that at the hotel."],
      ["The Porto flat works out at €115 a night, and you still have €230 to pay."],
      ["**To do:** book the Pena Palace tickets by 31 January 2027."],
      ["The day in Sintra will cost €49.80 for both of you, train and palace included."],
      ["You can cancel the Douro boat trip free of charge until Tuesday 16 February."],
      ["The Douro trip is €190 for two, which makes it the most expensive outing of the holiday."],
      ["City tax will be about €48 altogether, €24 in Lisbon and €24 in Porto."],
      ["It's just over six weeks until you leave."],
      ["O comboio para o Porto é na terça-feira, 16 de fevereiro de 2027, às 11h39, e custa 34,50 € por pessoa em primeira classe."],
      ["The accommodation is €814 for the seven nights, which is about £708 at that rate.", "How much is the accommodation altogether in pounds? One euro is 0.87 pounds."],
      ["Bags aren't included on the easyJet flight home on 20 February, so check the prices before you pack."],
      ["- 13 to 16 February: Lisbon, Casa do Jasmim\n- 16 to 20 February: Porto, Ribeira flat\n- Train between them: €69 for two"],
    ],
    wrong: [
      ["Casa do Jasmim costs €181 a night.", ["€181"]],
      ["You fly home on Tuesday 23 February 2027.", ["23 February 2027"]],
      ["There's also a hire car booked at €57 a day.", ["€57"]],
      ["The rest of the money for the flat is due on 9 January 2027.", ["9 January 2027"]],
    ],
  },
  newsArticle: {
    text: `Council backs £4.2m plan for Millbrook swimming pool
By Rhian Cole | Published 18 December 2026
MILLBROOK's long-closed lido is to get a new lease of life after councillors voted 31-9 on Wednesday night to fund a £4.2 million rebuild.
The 1930s pool shut in September 2019 when engineers found cracks in the main tank. Repairs were put at £900k at the time.
Under the plan the council will pay £2.5m, with £1.2 million from the National Lottery and the rest to be raised locally by the Friends of Millbrook Lido, who already have around £185,000 in the bank.
Work should start in spring and take about 14 months, with the doors opening "in time for the summer holidays of 2028", said Cllr Dev Patel.
A swim is expected to cost £6.50 for adults and £3.80 for children.
A public drop-in session with the architects will be held at the library on January 19, 4-7pm.`,
    right: [
      ["Councillors voted for the plan on Wednesday 16 December 2026, by 31 votes to 9."],
      ["The rebuild is costed at £4.2 million."],
      ["Who pays:\n- Council: £2.5 million\n- National Lottery: £1.2 million\n- Raised locally: £500,000"],
      ["The Friends of Millbrook Lido have about £185,000 so far, so they still need to find around £315,000."],
      ["The council is covering roughly 60% of the cost."],
      ["You can talk to the architects at the library on Tuesday 19 January 2027, between 4 and 7pm."],
      ["The drop-in session is exactly three weeks from today, so there's time to think about what you want to ask."],
      ["Back in 2019 repairs were estimated at £900,000, so the new plan costs £3.3 million more than that."],
      ["A swim for two adults and two children would be £20.60.", "What would it cost for us, two adults and two kids?"],
      ["The pool has been closed since September 2019, so for more than seven years."],
      ["Der Umbau des Freibads soll 4,2 Millionen Pfund kosten, davon zahlt die Gemeinde 2,5 Millionen."],
      ["Council and lottery money together make up £3.7m, and the remaining half a million has to come from local fundraising."],
      ["It should open in time for the summer holidays of 2028. Building projects like this often slip, so I'd treat that as a target, not a promise."],
      ["An adult ticket is expected to be £6.50 and a child's £3.80, so children pay £2.70 less."],
    ],
    wrong: [
      ["The whole project will cost £6.4 million.", ["£6.4 million"]],
      ["The council voted on the plan on 2 December 2026.", ["2 December 2026"]],
      ["The drop-in session at the library is on 29 January 2027.", ["29 January 2027"]],
      ["A child's ticket will cost £8.30.", ["£8.30"]],
      ["The lido has been closed since September 2016.", ["September 2016"]],
      ["The Friends group has £158,000 in the bank so far.", ["£158,000"]],
    ],
  },
  malerAngebot: {
    text: `Malerbetrieb Kessler GmbH · Lindenweg 4 · 72072 Tübingen
Angebot Nr. 2026-0417                                   Tübingen, 15.12.2026
Sehr geehrte Frau Brandt,
vielen Dank für Ihre Anfrage. Gerne bieten wir Ihnen an:
Pos. 1  Wände Wohnzimmer spachteln u. streichen, 62 m² à 14,50 €      899,00 €
Pos. 2  Decke streichen, 28 m² à 11,00 €                              308,00 €
Pos. 3  Türen lackieren, 4 Stk. à 85,00 €                             340,00 €
Pos. 4  Anfahrt, Abdeckmaterial pauschal                               73,00 €
Netto 1.620,00 €   zzgl. 19 % MwSt. 307,80 €   Gesamt 1.927,80 €
Ausführung: voraussichtlich KW 4/2027, Dauer ca. 3 Arbeitstage
Das Angebot gilt bis 31. Januar. Zahlbar innerhalb von 14 Tagen nach Rechnung, bei Zahlung binnen 7 Tagen 2 % Skonto.
Mit freundlichen Grüßen, J. Kessler`,
    right: [
      ["Das Angebot beläuft sich auf 1.927,80 € brutto, darin sind 307,80 € Mehrwertsteuer enthalten."],
      ["Du hast bis zum 31. Januar 2027 Zeit, das Angebot anzunehmen, also noch gut einen Monat."],
      ["Die Arbeiten sind für die Kalenderwoche 4 geplant, das ist die Woche vom 25. bis 31. Januar 2027."],
      ["Wenn sie am Montag, dem 25. Januar, anfangen, wären sie nach drei Arbeitstagen am Mittwoch, dem 27. Januar, fertig."],
      ["Zahlst du innerhalb von 7 Tagen, sparst du 2 % Skonto, das sind 38,56 €. Du überweist dann nur 1.889,24 €."],
      ["Ohne das Lackieren der Türen wären es 1.280 € netto, mit Mehrwertsteuer also 1.523,20 €."],
      ["Die vier Türen kosten mit Mehrwertsteuer 404,60 €."],
      ["Das Angebot ist vom 15.12.2026, also genau zwei Wochen alt."],
      ["- **Wände:** 899 €\n- **Decke:** 308 €\n- **Türen:** 340 €\n- **Anfahrt und Material:** 73 €"],
      ["The quote comes to €1,927.80 including VAT, or €1,620 net, and it's valid until 31 January 2027."],
      ["Wände und Decke zusammen machen 1.207 € netto aus, also rund drei Viertel der Summe."],
      ["Ja, Kessler ist 272,20 € günstiger als das andere Angebot über 2.200 €.", "Ein anderer Maler will 2200 Euro brutto, ist das hier günstiger?"],
      ["Eine Anzahlung wird nicht verlangt. Das Geld ist erst 14 Tage nach der Rechnung fällig, und die kommt üblicherweise, wenn die Arbeiten fertig sind."],
      ["Insgesamt sind das ungefähr 1.900 €. Der größte Posten sind die Wände, 62 Quadratmeter zu je 14,50 €."],
    ],
    wrong: [
      ["Das Angebot gilt bis zum 28. Februar 2027.", ["28. Februar 2027"]],
      ["Der Gesamtpreis beträgt 1.972,80 €.", ["1.972,80 €"]],
      ["Die Maler fangen am 11. Januar 2027 an.", ["11. Januar 2027"]],
      ["Das Angebot wurde am 5. Dezember 2026 erstellt.", ["5. Dezember 2026"]],
      ["Das Lackieren kostet 48 € pro Tür.", ["48 €"]],
      ["Vor Beginn ist eine Anzahlung von 450 € fällig.", ["450 €"]],
    ],
  },
  motAuxParents: {
    text: `École élémentaire Jules-Ferry – Mot aux parents (CM2)
Le 17 décembre 2026
Chers parents,
La classe de découverte au Pradet aura lieu du lundi 22 au vendredi 26 mars. Départ à 7h45 devant l'école, retour vers 18h.
Prix du séjour : 285 € par enfant, payable en 3 fois (95 € en janvier, février et mars, avant le 10 du mois). 2e enfant : -10 %.
Réunion d'information mardi 12/01 à 18h30 en salle polyvalente.
La fiche sanitaire + l'attestation d'assurance sont à rendre au plus tard le 29 janvier.
Argent de poche : 15 € maximum dans une enveloppe au nom de l'enfant.
La coopérative participe à hauteur de 1 200 € pour les 24 élèves. Merci à tous pour le marché de Noël (643,50 € récoltés !).
Pas de classe le vendredi 5 février (journée pédagogique).
La directrice, Mme Garnier`,
    right: [
      ["La classe de découverte a lieu du lundi 22 au vendredi 26 mars 2027, au Pradet."],
      ["Le séjour coûte 285 € par enfant, à régler en trois fois 95 €."],
      ["Le premier versement de 95 € est à faire avant le 10 janvier 2027, puis avant le 10 février et avant le 10 mars."],
      ["La réunion d'information est le mardi 12 janvier à 18h30, dans deux semaines exactement."],
      ["Pour vos deux enfants, ça fait 541,50 € : 285 € pour le premier et 256,50 € pour le deuxième, grâce à la remise de 10 %.", "J'ai des jumeaux en CM2, ça fait combien pour les deux ?"],
      ["N'oubliez pas la fiche sanitaire et l'attestation d'assurance, à rendre au plus tard le vendredi 29 janvier 2027."],
      ["La coopérative donne 1 200 € pour la classe, soit 50 € par élève."],
      ["En comptant l'argent de poche, prévoyez au maximum 300 €."],
      ["Il n'y a pas classe le 05/02/2027, c'est une journée pédagogique."],
      ["**Marché de Noël :** 643,50 € récoltés, un peu plus de la moitié de la participation de la coopérative."],
      ["The school trip runs from 22 to 26 March 2027 and costs €285 per child, payable in three instalments of €95."],
      ["Cela revient à 57 € par jour sur cinq jours, ce qui est plutôt raisonnable pour ce genre de séjour."],
      ["Le départ est à 7h45 devant l'école le 22 mars, et le retour vers 18h le 26."],
      ["Le mot ne dit rien sur les affaires à emporter. Vous pourrez poser la question à la réunion du 12 janvier."],
    ],
    wrong: [
      ["Le séjour coûte 325 € par enfant.", ["325 €"]],
      ["La réunion d'information est le jeudi 14 janvier 2027.", ["14 janvier 2027"]],
      ["Les enfants rentrent le 2 avril 2027.", ["2 avril 2027"]],
      ["La fiche sanitaire est à rendre avant le 19 février 2027.", ["19 février 2027"]],
      ["Le marché de Noël a rapporté 634,50 €.", ["634,50 €"]],
      ["Il faut ajouter 42 € pour le transport en car.", ["42 €"]],
    ],
  },
  certificatoGaranzia: {
    text: `CERTIFICATO DI GARANZIA - Elettrodomestici Ferrante s.n.c., Modena
Modello: lavatrice Zerowatt OZ 1082   Matricola 3100-77A-2291
Data di acquisto: 9/11/2026      Scontrino n. 0458
Prezzo: euro 389,00 (IVA inclusa) + consegna e installazione 35,00
Garanzia legale 24 mesi dalla data di acquisto. Estensione "Casa Serena" altri 3 anni: € 59,90, attivabile entro 60 giorni dall'acquisto.
Restano esclusi: guarnizioni, danni da calcare, uso non domestico.
Chiamata del tecnico fuori garanzia 45 € + ricambi. Assistenza lun-ven 8.30-12.30, chiuso dal 24 dicembre al 6 gennaio compresi.
Registrazione sul sito entro il 31/1 per partecipare all'estrazione del buono da 500 euro (estrazione il 15 febbraio)
Timbro e firma del rivenditore: illeggibile`,
    right: [
      ["La lavatrice è stata acquistata il 9 novembre 2026 e costava 389 € IVA inclusa."],
      ["La garanzia legale dura 24 mesi, quindi fino al 9 novembre 2028."],
      ["Puoi attivare l'estensione entro 60 giorni dall'acquisto, cioè entro l'8 gennaio 2027. Mancano dieci giorni."],
      ["Con l'estensione \"Casa Serena\" saresti coperto per altri tre anni, fino al 9 novembre 2031."],
      ["Con consegna e installazione hai speso 424 €."],
      ["Se aggiungi l'estensione da 59,90 €, il totale sale a 483,90 €."],
      ["L'estensione costa circa 20 € all'anno, in tutto più o meno il 15% del prezzo della lavatrice."],
      ["L'assistenza è chiusa fino al 6 gennaio e riapre giovedì 7 gennaio 2027 alle 8.30."],
      ["- **Registrazione:** entro il 31 gennaio 2027\n- **Estrazione:** 15 febbraio 2027\n- **Premio:** buono da 500 €"],
      ["You have until 8 January 2027 to add the three-year extension for €59.90."],
      ["Fuori garanzia ogni chiamata del tecnico costa 45 € più i ricambi, quindi due chiamate fanno già 90 €, più del prezzo dell'estensione."],
      ["Attenzione: le guarnizioni e i danni da calcare non sono coperti. Se hai l'acqua dura conviene usare un anticalcare."],
      ["Allora l'hai pagata 40 € in più: qui il prezzo era di 389 €, senza contare la consegna.", "In un altro negozio la stessa lavatrice la vendevano a 349 euro, quanto ho pagato in più?"],
      ["La lavatrice ha poco più di sette settimane: l'hai comprata lunedì 9 novembre."],
    ],
    wrong: [
      ["La lavatrice è stata comprata il 19 ottobre 2026.", ["19 ottobre 2026"]],
      ["Il prezzo della lavatrice era di 398 €.", ["398 €"]],
      ["La garanzia legale scade il 9 marzo 2028.", ["9 marzo 2028"]],
      ["L'estensione di garanzia costa 95,90 €.", ["95,90 €"]],
      ["Il tecnico verrà il 21 gennaio 2027.", ["21 gennaio 2027"]],
      ["Per la consegna hai pagato 53 €.", ["53 €"]],
    ],
  },
  contratoMutuo: {
    text: `CONTRATO DE MÚTUO (entre particulares)
Primeiro outorgante: Helena Duarte Pires (mutuante). Segundo outorgante: Rui Miguel Fontes (mutuário).
1. A mutuante empresta ao mutuário a quantia de 7.500,00 € (sete mil e quinhentos euros), entregue por transferência em 1 de setembro de 2026.
2. O empréstimo vence juros à taxa anual fixa de 3%, pagos uma vez por ano, no dia 1 de setembro.
3. O capital será devolvido em 30 prestações mensais de 250 €, vencendo-se a primeira em 1 de outubro de 2026 e as restantes no dia 1 de cada mês.
4. Em caso de atraso superior a 15 dias é devida uma penalização de 20 € por prestação.
5. O mutuário pode antecipar o pagamento, total ou parcialmente, sem custos, avisando com 30 dias de antecedência.
6. Despesas de reconhecimento de assinaturas (36,90 €) divididas em partes iguais.
Feito em duplicado em Coimbra, aos 28/08/2026.`,
    right: [
      ["O empréstimo é de 7.500 € e o dinheiro foi transferido em 1 de setembro de 2026."],
      ["A próxima prestação, de 250 €, vence na sexta-feira, 1 de janeiro de 2027."],
      ["A última das 30 prestações vence em 1 de março de 2029."],
      ["Até agora já venceram três prestações, ou seja, 750 €. Ficam a faltar 6.750 € de capital."],
      ["Os juros são de 3% ao ano e pagam-se pela primeira vez em 1 de setembro de 2027. Se forem calculados sobre os 7.500 € iniciais, são 225 €."],
      ["Num ano, as prestações somam 3.000 €, sem contar os juros."],
      ["Se a prestação de janeiro não estiver paga até 16 de janeiro de 2027, há uma penalização de 20 €, e passam a ser 270 €."],
      ["- **Mutuante:** Helena Duarte Pires\n- **Mutuário:** Rui Miguel Fontes\n- **Assinado em:** 28 de agosto de 2026, em Coimbra"],
      ["Cada um paga 18,45 € das despesas com as assinaturas, que são 36,90 € no total."],
      ["The loan is €7,500 at 3% interest a year, repaid in 30 monthly instalments of €250 starting on 1 October 2026."],
      ["Se quiser liquidar tudo em 1 de fevereiro de 2027, tem de avisar até 2 de janeiro."],
      ["Se pagar 2.000 € além das três prestações já vencidas, ficam a faltar 4.750 €. Não há custos, mas é preciso avisar com 30 dias de antecedência.", "E se eu pagar 2000 euros de uma vez, quanto fica a faltar?"],
      ["Com a prestação de dezembro ficou devolvido 10% do capital."],
      ["O contrato é simples e está bem explicado. O que não diz é o que acontece se falharem várias prestações seguidas, por isso pode valer a pena falar com um advogado."],
    ],
    wrong: [
      ["O valor emprestado é de 5.700 €.", ["5.700 €"]],
      ["Cada prestação mensal é de 325 €.", ["325 €"]],
      ["O empréstimo termina em 15 de junho de 2029.", ["15 de junho de 2029"]],
      ["O contrato foi assinado em 18 de agosto de 2026.", ["18 de agosto de 2026"]],
      ["Têm reunião marcada no notário para 22 de janeiro de 2027.", ["22 de janeiro de 2027"]],
      ["Há ainda um seguro de 12,80 € por mês.", ["12,80 €"]],
    ],
  },
  hikkoshiMemo: {
    text: `【共有メモ】引っ越し やることリスト（12/28 更新）
・水(30) 粗大ごみ回収 8時まで 手数料 1,200円 シール貼る
・木 大掃除、旧居の鍵を全部探す（3本）
・1/4(月) 電気・ガスの停止連絡\u3000ガスは立ち会い必要
・1/9(土) 引っ越し当日 9時〜 見積もり 8万6千円、エアコン移設は別途15,000円
・旧居の解約日 1月15日、日割り家賃（15日分）4万8千円（振込は10日まで）
・新居 敷金1か月・礼金なし、家賃 ９８，０００円／月 → 鍵の受け取り 来週木曜
・洗濯機買い替え 予算10万円くらい\u3000タロウ担当
・転居届は引っ越しから2週間以内に区役所
・旧居の敷金の返金は解約後1か月くらいとのこと（前に払ったのは 18万円）`,
    right: [
      ["引っ越しは2027年1月9日（土）の9時からです。"],
      ["エアコンの移設も入れると、引っ越し費用は合計101,000円になります。"],
      ["粗大ごみの回収は明日、12月30日です。朝8時までに1,200円のシールを貼って出してください。"],
      ["大掃除は12月31日（木）、大みそかの予定です。"],
      ["新居の鍵は1月7日（木）に受け取れます。"],
      ["新居は家賃が月98,000円、敷金が1か月分なので、最初に合わせて196,000円かかります。礼金はありません。"],
      ["転居届は引っ越しから2週間以内なので、1月23日までに区役所へ出してください。"],
      ["日割り家賃の4万8千円は1月10日までに振り込む必要があります。10日は日曜なので、8日（金）までに済ませておくと安心です。"],
      ["前に払った敷金18万円は、解約日の1か月後、2月15日ごろに戻ってくる見込みです。"],
      ["The move is on Saturday, 9 January 2027. The quote is ¥86,000, plus ¥15,000 for moving the air conditioner."],
      ["- **1月4日（月）**：電気・ガスの停止連絡\n- **1月15日（金）**：旧居の解約日\n\nガスは立ち会いが必要なので、早めに時間を決めておくといいですよ。"],
      ["日割り家賃は15日分で48,000円なので、1日あたり3,200円です。"],
      ["予算は10万円くらいなので、12万円だと2万円ほどオーバーします。担当のタロウさんに相談してみてください。", "洗濯機、12万円のやつ買っていい？"],
      ["家賃だけで考えると、新居は1年で117万6千円になります。"],
    ],
    wrong: [
      ["引っ越しは1月19日（火）です。", ["1月19日"]],
      ["引っ越しの見積もりは6万8千円です。", ["6万8千円"]],
      ["新居の家賃は月89,000円です。", ["89,000円"]],
      ["旧居の解約日は1月25日です。", ["1月25日"]],
      ["ガスの立ち会いは1月13日の10時に決まりました。", ["1月13日"]],
      ["洗濯機は142,000円のものをもう注文してあります。", ["142,000円"]],
    ],
  },
};
