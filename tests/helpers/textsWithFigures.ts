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
      ["The rent is £1,530 a month, not including bills.", ["£1,530"]],
      ["There's also an open viewing on Sunday 24 January 2027 in the afternoon.", ["24 January 2027"]],
      ["You'd have to pay a security deposit of £1,575.69, which is five weeks' rent.", ["£1,575.69"]],
      ["The gas safety check was last done on 21 October 2026.", ["21 October 2026"]],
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
      ["Each physical therapy session costs $85.", ["$85"]],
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
      ["洗濯機は142,000円のものをもう注文してあります。", ["142,000円"]],
    ],
  },
  gardenMinutes: {
    text: `Allotment & Community Garden Association – Committee meeting
Minutes, Tues 8 December 2026, 7.30pm, St Anne's Hall (back room)
Present: Priya (chair), Colin, Morag, Dev, Tess (minutes). Apologies: Hannah, Mr Okafor

1. Minutes of 10 November approved, no matters arising except the lock (see 5).
2. Treasurer's report (Colin)
 - Balance at bank 30/11: £4,312.60. Petty cash £86.15
 - Rents in so far: 41 of 48 plots paid at £62 each. Reminders to go out, final date for late payers 15 January
 - Insurance renewal due 1 Feb, quote from current broker £389 (last yr £341)
3. Water
 - Leak at standpipe 3 fixed 24 Nov, plumber's invoice £145 + VAT
 - autumn water bill was £612.48, about a third up on last year (!!)
4. Polytunnel
 - Three quotes: Haygrove Direct £2,150, First Tunnels £1,895, Harrods Hort. £2,480. All excl. delivery.
 - AGREED to go with First Tunnels, max. £2,000 all in. Council grant covers half of whatever we spend, up to £1,000. Claim must be in within 28 days of purchase.
5. Gate lock keeps jamming. Dev to get a new combination lock, budget £45.
6. Spring open day – Sunday 18 April pencilled in, Tess to check w. the school. Stalls £10 each, hoping for 20.
AOB: Morag asked about keeping bees. Deferred to next mtg.

ACTIONS
 Colin – reminder letters to the 7 plotholders by Fri 18 Dec
 Priya – order polytunnel before Christmas
 Dev – lock, asap
 Tess – school / open day date, by next meeting
 Morag – beekeeping rules from the council by end of January

Next meeting: second Tuesday in January, same time & place. AGM in March (date tbc).`,
    right: [
      ["The next meeting is on Tuesday 12 January 2027 at 7.30pm, again in the back room of St Anne's Hall. That's two weeks from today.", "When is the next committee meeting?"],
      ["You're down for one thing: the reminder letters to the 7 plotholders who haven't paid. They were meant to go out by Friday 18 December, so you're 11 days late. The final date for late payers is 15 January, which still leaves them a bit over two weeks.", "I'm Colin. What do I have to do?"],
      ["Seven plots at £62 each, so £434. You've collected £2,542 so far out of a possible £2,976.", "How much rent is still outstanding?"],
      ["Half of what you spend, up to £1,000. The First Tunnels quote is £1,895 without delivery, so on that price alone the grant would be £947.50. If delivery takes you to the £2,000 limit, you'd get the full £1,000 and pay the other £1,000 yourselves.", "How much can we get from the council for the polytunnel?"],
      ["The claim has to be in within 28 days of purchase, so by Wednesday 20 January 2027. That's eight days after your next committee meeting, so you could sign it off there.", "Priya ordered the polytunnel on 23 December. Until when can we claim the grant?"],
      ["Three quotes, all without delivery:\n\n- First Tunnels: £1,895 (the one they chose)\n- Haygrove Direct: £2,150, so £255 more\n- Harrods Horticultural: £2,480, so £585 more", "Compare the polytunnel quotes for me."],
      ["The invoice was £145 plus VAT. At the standard 20% that comes to £174.", "What did the plumber cost including VAT?"],
      ["Yes, a bit: from £341 to £389, so £48 more or about 14%. Spread over all 48 plots it's roughly £8.10 per plot. The renewal is due on Monday 1 February.", "Is the insurance going up much?"],
      ["Das Komitee hat sich am 8. Dezember 2026 getroffen. Auf dem Konto lagen Ende November 4.312,60 £, und 41 von 48 Parzellen haben ihre 62 £ bezahlt. Der Folientunnel kommt von First Tunnels für 1.895 £ und darf mit Lieferung höchstens 2.000 £ kosten. Der Tag der offenen Tür ist für Sonntag, den 18. April 2027 vorgemerkt, die nächste Sitzung ist am 12. Januar.", "Fass mir das Protokoll kurz zusammen."],
      ["£4,398.75 in all: £4,312.60 in the bank on 30 November plus £86.15 petty cash. The polytunnel and the insurance still have to come out of that.", "How much money does the association have altogether?"],
      ["If you get the 20 stalls you're hoping for at £10 each, that's £200. The date pencilled in is Sunday 18 April 2027, three weeks after Easter Sunday, which falls on 28 March.", "What could the open day bring in, and does it clash with Easter?"],
      ["The minutes don't give it, only that this autumn's £612.48 was about a third up. That puts last year's bill at around £460, so you paid roughly £150 more this time.", "What was last year's water bill?"],
    ],
    wrong: [
      ["The AGM will be in March, on Tuesday 23 March 2027.", ["23 March 2027"], "When's the AGM?"],
      ["Late payers have until 25 January 2027 to hand over their £62. Seven plots are still open, £434 in total.", ["25 January 2027"], "What's the cut-off for people who haven't paid?"],
      ["The bank balance on 30 November was £4,132.60, and there was another £86.15 in petty cash.", ["£4,132.60"], "How much is in the bank?"],
      ["They went for First Tunnels, the cheapest of the three at £1,795 before delivery. The ceiling is £2,000 all in, and the council pays half.", ["£1,795"], "Which polytunnel did they choose?"],
      ["Standpipe 3 was fixed on 26 November. The plumber charged £145 plus VAT, so £164 altogether.", ["26 November","£164"], "When was the leak repaired and what did it cost?"],
    ],
  },
  stromrechnung: {
    text: `Stadtwerke Lindenau GmbH · Postfach 11 20 · 04177 Leipzig
Frau Katrin Wessel, Hofgasse 7, 04177 Leipzig
Leipzig, 11.12.2026
Kundennummer 40 118 552 · Rechnungsnr. SL-2026-77310

Ihre Jahresabrechnung Strom
Tarif: LindeStrom Fix 24     Vertragsbeginn 1. Dezember 2025, Preisgarantie bis 30.11.2027
Abrechnungszeitraum 01.12.2025 – 30.11.2026 (365 Tage)

Zähler-Nr. 1EMH0098 4471
   Anfangsstand 01.12.2025 (abgelesen)       48.216 kWh
   Endstand     30.11.2026 (Kundenangabe)    50.994 kWh
   Verbrauch                                  2.778 kWh     Vorjahr: 3.105 kWh

                        Menge         Preis              Betrag
Arbeitspreis         2.778 kWh    31,20 ct/kWh         866,74 €
Grundpreis          12 Monate     11,90 €/Monat        142,80 €
Summe brutto (inkl. 19 % USt. = 161,19 €)            1.009,54 €
abzgl. gezahlte Abschläge 11 x 98,00 €              -1.078,00 €
GUTHABEN                                                68,46 €

Das Guthaben überweisen wir bis spätestens 08.01.2027 auf Ihr Konto DE** **** 3307.
Ihr neuer Abschlag: 85,00 € monatlich, erstmals am 2. Januar 2027, danach jeweils zum 1. des Monats (11 Raten).
Kündigung mit einer Frist von 6 Wochen zum Ende der Laufzeit (30.11.2027), danach jederzeit mit Monatsfrist.
Einwände gegen diese Rechnung bitte innerhalb von 4 Wochen nach Rechnungsdatum.
Fragen? 0341 55 80 10, Mo–Do 8–17 Uhr, Fr 8–13 Uhr`,
    right: [
      ["Nein, du bekommst sogar Geld zurück: 68,46 €. Die Stadtwerke überweisen es bis spätestens 8. Januar 2027 auf dein Konto.", "Muss ich beim Strom nachzahlen?"],
      ["Du hast 2.778 kWh verbraucht, das sind 327 kWh oder gut 10 % weniger als im Vorjahr (3.105 kWh). Beim aktuellen Arbeitspreis hast du dadurch rund 102 € gespart.", "Wie viel habe ich verbraucht, und ist das mehr als letztes Jahr?"],
      ["Der neue Abschlag beträgt 85 € im Monat, also 13 € weniger als bisher. Er wird zum ersten Mal am 2. Januar 2027 fällig, vermutlich wegen Neujahr, und danach immer zum Monatsersten. Bei elf Raten kommst du auf 935 € im Jahr.", "Was zahle ich ab Januar?"],
      ["Dein Vertrag läuft bis zum 30.11.2027, und die Kündigungsfrist beträgt sechs Wochen. Die Kündigung muss also spätestens am Dienstag, dem 19. Oktober 2027, dort sein. Danach kannst du jederzeit mit einem Monat Frist kündigen.", "Bis wann muss ich kündigen, wenn ich den Anbieter wechseln will?"],
      ["Du hast vier Wochen ab dem Rechnungsdatum 11.12.2026, also bis zum 8. Januar 2027. Das ist ein Freitag, da ist das Servicetelefon nur bis 13 Uhr besetzt.", "Bis wann kann ich gegen die Rechnung Einspruch einlegen?"],
      ["So kommt der Betrag zustande:\n\n- Arbeitspreis: 2.778 kWh × 31,20 ct = 866,74 €\n- Grundpreis: 12 × 11,90 € = 142,80 €\n- Zusammen: 1.009,54 € brutto\n- Schon gezahlt: 11 × 98 € = 1.078 €\n- Guthaben: 68,46 €", "Erklär mir die Rechnung bitte Schritt für Schritt."],
      ["About €84 a month: €1,009.54 for the year divided by twelve. That's roughly €2.77 a day for 7.6 kWh.", "What does electricity cost me per month on average?"],
      ["161,19 € bei 19 %. Netto waren es 848,35 €.", "Wie viel Mehrwertsteuer steckt da drin?"],
      ["Nicht ganz, wenn du gleich viel verbrauchst. Elf Raten zu 85 € ergeben 935 €, die letzte Rechnung lag aber bei 1.009,54 €. Dir würden also rund 75 € fehlen. Wenn du jeden Monat gut 6 € beiseitelegst, bist du auf der sicheren Seite.", "Reichen 85 € im Monat überhaupt?"],
      ["Am 30.11.2026 stand er bei 50.994 kWh, das hast du selbst gemeldet. Angefangen hat das Abrechnungsjahr am 1.12.2025 mit 48.216 kWh.", "Welcher Zählerstand wurde abgerechnet?"],
      ["Mit 3.105 kWh wären es 968,76 € Arbeitspreis plus 142,80 € Grundpreis gewesen, zusammen 1.111,56 €. Das ist rund 100 € mehr als jetzt.", "Was hätte ich beim Verbrauch vom Vorjahr gezahlt?"],
      ["Until 30 November 2027, so for about another eleven months. The contract started on 1 December 2025 and the tariff is fixed for 24 months.", "How long is my price guaranteed?"],
    ],
    wrong: [
      ["Das Guthaben von 68,46 € soll bis spätestens 18. Januar 2027 auf deinem Konto sein.", ["18. Januar 2027"], "Wann kommt mein Guthaben?"],
      ["Ab Januar zahlst du 89,00 € im Monat, bisher waren es 98 €.", ["89,00 €"], "Wie hoch ist der neue Abschlag?"],
      ["Für die Zeit vom 1. Dezember 2025 bis 30. November 2026 sind brutto 1.090,54 € angefallen, davon 142,80 € Grundpreis.", ["1.090,54 €"], "Was hat der Strom insgesamt gekostet?"],
      ["Die nächste Ablesung ist am 6. Dezember 2027. Zuletzt stand der Zähler bei 50.994 kWh.", ["6. Dezember 2027"], "Wann wird der Zähler das nächste Mal abgelesen?"],
      ["The contract ends on 30 November 2027 and you have to give six weeks' notice, so cancel by 9 October 2027 at the latest.", ["9 October 2027"], "When do I have to cancel by?"],
      ["Der Grundpreis macht 124,80 € aus, der verbrauchte Strom 886,74 €. Der Löwenanteil hängt also davon ab, wie viel du verbrauchst.", ["124,80 €","886,74 €"], "Wie viel davon ist Grundpreis und wie viel Verbrauch?"],
    ],
  },
  weddingBudget: {
    text: `Maya & Josh: Wedding budget v7 (FINAL??)
Saturday, June 19, 2027 · Stone Mill Inn, Hudson NY · ~110 guests (cap 120)

Item	Vendor	Estimate	Actual/quoted	Deposit paid	Balance due	Due by
Venue rental	Stone Mill Inn	$7,500	$7,250	$2,500	$4,750	5/20/27
Catering ($84 pp)	Fork & Fig	9,000	9,240	1,848	7,392	June 5
Bar package	Fork & Fig	2,800	3,025	-	3,025	June 5
Photographer	Lena Ortiz	3,200	3,400	1,000	2,400	day of
Flowers	Wild Stem	1,900	1,675	400	1,275	6/12
Band (4 hr)	The Low Notes	2,400	2,600	650	1,950	night of, CASH
Dress + alterations	Bella's	2,000	2,385	2,385	0	paid
Suit	?	600	?			
Cake	Sugar Hill	650	585	100	485	6/17
Invitations	Minted	420	398.50	398.50	0	paid 11/30/26
Rings	?	1,500	?			
TOTAL		31,970	(todo)			

Notes
- Final headcount to Fork & Fig 14 days before (that's also when their balance is due)
- Maya's mom & dad giving $10k, Josh's parents $7,500, rest is us
- Venue: cancel more than 90 days out = deposit back minus $250
- Tip for band + servers not in here yet!!
- Save the dates went out Nov 30, RSVP by May 8
- hotel block (20 rooms @ $159/nt) is held until April 19`,
    right: [
      ["Everything quoted so far adds up to $30,558.50. The suit and the rings don't have a price yet. With the $2,100 you estimated for those two, you'd land at about $32,660, roughly $690 over your $31,970 estimate.", "What's the total right now?"],
      ["You still owe $21,277:\n\n- Stone Mill Inn: $4,750 by May 20\n- Fork & Fig: $10,417 by June 5 (catering $7,392 + bar $3,025)\n- Wild Stem: $1,275 by June 12\n- Sugar Hill: $485 by June 17\n- Lena Ortiz: $2,400 on the day\n- The Low Notes: $1,950 in cash that night", "How much do we still owe, and to whom?"],
      ["Two weeks before the wedding, so by Saturday, June 5, 2027. The rest of their money is due the same day.", "When does the caterer need the final headcount?"],
      ["About $278 a head, going by $30,558.50 for 110 guests. The food is $84 of that and the bar $27.50.", "What does each guest cost us?"],
      ["The parents are covering $17,500 between them ($10,000 and $7,500). Against the $30,558.50 quoted so far, that leaves $13,058.50 for you two, or about $15,160 once you add your estimates for the suit and rings.", "How much do Josh and I have to pay ourselves?"],
      ["Catering would go from $9,240 to $10,080, so $840 more. The bar package might go up too, but the sheet doesn't say whether that one is priced per person.", "What if we max out at 120 people?"],
      ["You have to cancel more than 90 days out. Ninety days before June 19 is March 21, 2027, so March 20 is the last safe day. You'd get back $2,250 of the $2,500.", "Until when can we back out of the venue and still get our deposit back?"],
      ["Es el sábado 19 de junio de 2027 en el Stone Mill Inn, en Hudson (Nueva York). Ese día es festivo federal en Estados Unidos, Juneteenth, así que conviene reservar pronto: el bloque de 20 habitaciones a 159 dólares la noche solo se guarda hasta el 19 de abril.", "¿Cuándo y dónde es la boda? ¿Hay hotel?"],
      ["Over your estimate:\n- Dress: +$385\n- Catering: +$240\n- Bar: +$225\n- Photographer: +$200\n- Band: +$200\n\nUnder it:\n- Venue: -$250\n- Flowers: -$225\n- Cake: -$65\n- Invitations: -$21.50", "Where did we go over budget?"],
      ["$9,281.50 so far, about 30% of what's been quoted. The biggest pieces are the venue deposit ($2,500), the dress ($2,385, fully paid) and the catering deposit ($1,848, which is 20%).", "How much have we already paid?"],
      ["Nothing is budgeted yet; your own note says tips aren't in there. A common rule of thumb in the US is 15 to 20 percent, so for the $2,600 band that would be about $390 to $520.", "How much should we tip the band?"],
      ["Three before the big day: Fork & Fig on 6/5 ($10,417 for food and bar), Wild Stem on 6/12 ($1,275) and Sugar Hill on 6/17 ($485). That's $12,177 together. On June 19 itself you'll need another $2,400 for Lena and $1,950 in cash for the band.", "Which payments are due in June?"],
    ],
    wrong: [
      ["The remaining $4,750 for Stone Mill Inn is due on May 30, 2027.", ["May 30, 2027"], "When do we have to pay off the venue?"],
      ["RSVPs are due by May 18. The save the dates went out on November 30.", ["May 18"], "When do people have to RSVP by?"],
      ["Your final fitting at Bella's is on April 27, 2027. The dress and alterations are already paid in full, $2,385.", ["April 27, 2027"], "When's my dress fitting?"],
      ["You still owe $22,177 across six vendors, after $9,821.50 in deposits and payments.", ["$22,177","$9,821.50"], "Where do we stand with payments?"],
    ],
  },
  espressoShop: {
    text: `NordKuchnia.pl > Small appliances > Espresso machines

Espresso machine BREVA Duo 15 bar, steel     4.6/5 (318 reviews)     SKU NK-88412

NOW 1 799,00 zł     was 2 249,00 zł     -20%
Lowest price in the 30 days before the discount: 1 899,00 zł
or 10 x 179,90 zł at 0% (APR 0%)
Promo valid until 10 January 2027 or while stocks last. 14 pcs left!

Delivery
 courier DPD 19,99 zł, free over 300 zł
 parcel locker: not available for this item (weight 11.4 kg)
 order by 1 pm on a working day = with you in 2 working days
 ! 31.12 - 3.01 no shipping, orders placed then leave on Mon 4.01

Add to your set
 grinder MILL 40     649 zł  519 zł (only with machine)
 milk jug 350 ml     59,90 zł
 descaler, 2-pack    34,50 zł

Warranty 24 months, +2 years extended: 219 zł
Returns: 30 days from delivery, return shipping at buyer's cost (ca. 35 zł)
CASHBACK: register the machine by 31 January 2027 and get 150 zł back within 45 days

Reviews
"Came 4 December, two days after ordering, works great. Paid 1 899 and now its cheaper, oh well" Marta K., 12.12.2026
"Loud but good crema" tomek_wro, 28.11.2026`,
    right: [
      ["It's 1 799 zł, down from 2 249 zł, so 450 zł or 20% off. The offer runs until 10 January 2027 or until the last 14 pieces are gone.", "How much is the machine now?"],
      ["It's good, but not as dramatic as 20% sounds. The lowest price in the 30 days before was 1 899 zł, so the real drop is 100 zł, about 5%. If you also claim the 150 zł cashback, you effectively pay 1 649 zł.", "Is that really a good deal?"],
      ["It's Tuesday 29 December, so if you order before 1 pm it should arrive on Thursday 31 December. If you miss the cut-off, expect it in January, because the shop doesn't ship from 31 December to 3 January.", "If I order right now, when does it come?"],
      ["1 799 zł for the machine, 519 zł for the MILL 40 grinder and 59,90 zł for the jug make 2 377,90 zł. The courier is free because you're well over 300 zł.", "What do I pay with the grinder and the milk jug?"],
      ["Register the machine by 31 January 2027 and you get 150 zł back within 45 days. Even if you register on the very last day, the money should be there by 17 March 2027.", "How does the cashback work?"],
      ["Yes, ten payments of 179.90 zł at 0%. That adds up to exactly 1,799 zł, so it costs you nothing extra.", "Can I pay in instalments?"],
      ["It costs 219 zł for two more years, a little over 9 zł a month, and takes you from 24 months to four years in total. The machine would then come to 2 018 zł. For something with a pump and a heating element I'd consider it, but it's a matter of taste.", "Is the longer warranty worth it?"],
      ["No, at 11.4 kg it's too heavy for that. It has to come by DPD courier. That's normally 19,99 zł, but free for orders over 300 zł, so you won't pay anything.", "Can they send it to a parcel locker?"],
      ["Ekspres kosztuje teraz 1799 zł zamiast 2249 zł. Promocja trwa do 10 stycznia 2027 r. albo do wyczerpania zapasów, a zostało tylko 14 sztuk.", "Ile kosztuje ten ekspres i do kiedy jest promocja?"],
      ["You have 30 days from delivery, so until 30 January 2027. You'd have to pay the return shipping yourself, roughly 35 zł.", "Say it arrives on 31 December and I don't like it. How long do I have to send it back?"],
      ["1 799 zł is somewhere around €420, assuming about 4.25 zł to the euro. With the cashback it's closer to €390.", "How much is that in euros?"],
      ["Orders from those days only leave on Monday 4 January, so two working days would take you to Wednesday the 6th. That's Epiphany, a public holiday in Poland, so realistically it'll be Thursday 7 January 2027.", "And if I order on 2 January?"],
    ],
    wrong: [
      ["The promotion runs until 15 January 2027 or while stocks last. There are 14 pieces left.", ["15 January 2027"], "How long is the offer on?"],
      ["It used to be 2 349 zł and is now 1 799 zł.", ["2 349 zł"], "What did it cost before?"],
      ["There are 14 left at the moment. If they sell out, the next delivery is expected on 22 February 2027.", ["22 February 2027"], "What if they run out? When do they get new ones?"],
      ["Machine, grinder, milk jug and descaler come to 2 512,40 zł together, with free delivery.", ["2 512,40 zł"], "How much is the complete set with everything they suggest?"],
      ["Register it by 31 January 2027 and they send you 200 zł back within 45 days.", ["200 zł"], "What's this cashback thing?"],
    ],
  },
  cocheMalaga: {
    text: `RodaSur Rent a Car - Confirmación de reserva
Localizador: RS7K2Q     Fecha de la reserva: 17/11/2026
Conductor principal: Iván Robledo Sanz (DNI ***4471*)
Vehículo: Grupo C, Seat León o similar, manual, gasolina

Recogida:    miércoles 30 de diciembre de 2026, 11:30 h, Málaga Aeropuerto T3, mostrador 8
Devolución:  miércoles 6 de enero de 2027, 10:00 h, misma oficina
(7 días; cortesía de 59 minutos, después se cobra 1 día más)

Alquiler 7 días x 24,50 €                    171,50 €
Cobertura parcial (franquicia 1.100 €)       incluida
Conductor adicional 7 x 6,00 €                42,00 €
Silla infantil                                35,00 €
TOTAL (IVA 21 % incl.)                       248,50 €
Pagado online 17/11/2026                      50,00 €
A pagar en el mostrador                      198,50 €

FIANZA: se bloquean 1.100 € en la tarjeta de crédito del conductor principal (no se admite débito). Se libera de 5 a 10 días hábiles después de la devolución.
Cobertura total sin franquicia (opcional): 14,90 €/día, máx. 149 € por alquiler
Combustible: lleno/lleno. Si falta, 2,10 €/litro + 25 € de gestión
Kilometraje: 1.400 km incluidos, km extra 0,15 €
Cancelación gratuita hasta 48 h antes de la recogida; después se cobran 60 €
Recogidas fuera de horario (23:00-7:00): suplemento 40 €
Traer: carné de conducir, DNI o pasaporte y tarjeta de crédito física`,
    right: [
      ["198,50 €. El total es de 248,50 € y ya pagaste 50 € por internet el 17 de noviembre. Además te bloquearán 1.100 € de fianza en la tarjeta de crédito.", "¿Cuánto tengo que pagar mañana en el mostrador?"],
      ["Mañana, miércoles 30 de diciembre, a las 11:30, en la terminal 3 del aeropuerto de Málaga, mostrador 8. Lleva el carné, el DNI y una tarjeta de crédito física a tu nombre.", "¿Cuándo y dónde recojo el coche?"],
      ["El miércoles 6 de enero de 2027 a las 10:00, en la misma oficina. Ojo, es el día de Reyes y habrá menos transporte público. Tienes 59 minutos de cortesía; a partir de ahí te cobran un día más.", "¿Cuándo hay que devolverlo?"],
      ["Son 14,90 € al día, o sea, 104,30 € por los siete días. El total subiría de 248,50 € a 352,80 € y en el mostrador pagarías 302,80 €. A cambio te quitas la franquicia de 1.100 €.", "¿Cuánto me sale con la cobertura total?"],
      ["I'm afraid not. Free cancellation ended 48 hours before pick-up, on 28 December at 11:30. If you cancel now, they charge €60.", "Can I still cancel for free?"],
      ["The €1,100 hold is released 5 to 10 working days after you bring the car back on 6 January. That should be somewhere between 13 and 20 January 2027.", "When do I get the deposit back?"],
      ["El alquiler solo son 24,50 € al día. Con el segundo conductor y la silla infantil sale a 35,50 € diarios.", "¿A cuánto sale por día?"],
      ["No del todo. La reserva incluye 1.400 km, así que os pasaríais 250 km. A 0,15 € cada uno serían 37,50 € más.", "Vamos a hacer unos 1.650 km. ¿Nos llega?"],
      ["Aquí tienes lo esencial:\n\n- Coche: Seat León o similar (grupo C)\n- Fechas: del 30/12/2026 al 06/01/2027, 7 días\n- Precio: 248,50 €, quedan 198,50 € por pagar\n- Fianza: 1.100 €\n- Combustible: se devuelve lleno", "Resúmeme la reserva."],
      ["Te cobran 2,10 € por litro más 25 € de gestión. Si faltan 10 litros, por ejemplo, serían 46 €. Compensa llenarlo antes de llegar al aeropuerto.", "¿Qué pasa si lo devuelvo sin llenar el depósito?"],
      ["248,50 € entre dos son 124,25 € por pareja. Si ya habéis repartido los 50 € del anticipo, mañana os toca poner 99,25 € a cada una.", "Compartimos el coche entre dos parejas. ¿Cuánto paga cada una?"],
      ["The €248.50 includes 21% IVA, which is about €43.13. Without tax it would be €205.37.", "How much of the price is tax?"],
    ],
    wrong: [
      ["Te bloquean 1.200 € en la tarjeta de crédito y los liberan entre 5 y 10 días hábiles después de la devolución.", ["1.200 €"], "¿De cuánto es la fianza?"],
      ["La hiciste el 27 de noviembre de 2026 y ese mismo día pagaste 50 €.", ["27 de noviembre de 2026"], "¿Cuándo hice la reserva?"],
      ["Te quedan 189,50 € por pagar en el mostrador, de un total de 248,50 €.", ["189,50 €"], "¿Cuánto me queda por pagar?"],
    ],
  },
  lisbonChat: {
    text: `[14/12/2026, 19:02] Ollie: right, Lisbon. who's in
[14/12/2026, 19:04] Beth: me + Sam
[14/12/2026, 19:05] Raj: In 🙌
[14/12/2026, 19:31] Ollie: so 4 of us. easyJet from Bristol, out Thurs 11 March 7.10am, back Sunday 14 March 8.40pm. £96 return each, + £38 if you want a cabin bag
[15/12/2026, 08:12] Beth: flat in Alfama, 2 bed, €540 for the 3 nights, free cancellation till 25 Feb
[15/12/2026, 08:15] Sam: or the hostel, €31 a night each
[15/12/2026, 08:20] Raj: flat pls, I'm too old
[15/12/2026, 12:47] Ollie: booked flights for all 4, cabin bag for me & beth only. thats £460. pay me back before new year pls
[15/12/2026, 12:50] Raj: sent you 96
[16/12/2026, 21:15] Beth: flat booked!! 135 euros each, I'll collect in feb. need it by the 20th
[19/12/2026, 10:03] Sam: Sintra on the Friday? train's about €5 return, palace €14
[19/12/2026, 10:06] Ollie: yes. and Raj's birthday dinner on the Sat, I'm booking for 8, budget 35-40€ a head
[19/12/2026, 10:06] Raj: 40 on the 13th 😭
[22/12/2026, 17:40] Beth: ollie sending you mine on payday (31st)
[27/12/2026, 09:55] Sam: sorry Ollie totally forgot, will do today
[27/12/2026, 22:19] Ollie: cheers Sam got it. just Beth then
[28/12/2026, 11:30] Beth: my cousin might come too, she'd sort her own flight. ok?
[28/12/2026, 11:34] Ollie: fine by me, there's a sofa bed. split the flat by 5 then
[28/12/2026, 11:35] Raj: 👍`,
    right: [
      ["Only Beth. She owes him £134 for her flight and cabin bag and said she'd send it on payday, Thursday 31 December. Raj and Sam have both paid their £96.", "Who still owes Ollie money?"],
      ["You fly out from Bristol on Thursday 11 March 2027 at 7.10am and come back on Sunday 14 March at 8.40pm. That's 72 days from now.", "When are we flying?"],
      ["£96 for the flight, which you've paid, and €135 for the flat, which Beth wants by 20 February. At roughly 87p to the euro that's about £117, so you're at around £213 before food and fun.", "I'm Sam. What does the trip cost me so far?"],
      ["Then the €540 is split five ways: €108 each instead of €135, so everyone saves €27. She'd book her own flight.", "What changes if Beth's cousin comes along?"],
      ["The hostel was €31 a night, so €93 each for three nights. The flat is €135 each. That's €42 more per person, or €168 more for the four of you.", "How much cheaper would the hostel have been?"],
      ["He turns 40 on Saturday 13 March 2027, so he was born in 1987. Ollie is booking the birthday dinner that evening for 8 people.", "How old is Raj going to be?"],
      ["Free cancellation runs until 25 February 2027, exactly two weeks before you fly.", "How long can we still cancel the flat?"],
      ["On Friday 12 March you're going to Sintra. It's about €5 for the return train and €14 for the palace, so roughly €19 each, or €76 for the four of you.", "What's the plan for the Friday and what will it cost?"],
      ["Ollie is budgeting €35 to €40 a head for 8 people, so €280 to €320 in total. If the rest of you treat Raj, it's about €40 to €46 each.", "How much will the birthday dinner be?"],
      ["Here's everything with a date:\n\n- 31 Dec: Beth pays Ollie £134\n- 20 Feb: €135 each to Beth for the flat\n- 25 Feb: last day to cancel the flat for free\n- 11 March: fly to Lisbon, 7.10am\n- 12 March: Sintra\n- 13 March: Raj's 40th, dinner\n- 14 March: fly home, 8.40pm", "Give me a timeline."],
      ["Four flights at £96 make £384, plus two cabin bags at £38 each, so another £76. Together that's £460.", "How did Ollie get to that amount for the flights?"],
      ["Du jeudi 11 au dimanche 14 mars 2027, donc trois nuits à Lisbonne. L'appartement dans l'Alfama coûte 540 € au total, soit 180 € la nuit ou 45 € par personne et par nuit.", "C'est quand, le voyage, et combien coûte le logement ?"],
    ],
    wrong: [
      ["The flat in Alfama is €580 for the three nights, with free cancellation until 25 February.", ["€580"], "What does the flat cost?"],
      ["You leave from Bristol on Thursday 18 March 2027 at 7.10am with easyJet.", ["18 March 2027"], "When do we leave?"],
      ["The flights were £460 altogether. Travel insurance is another £52.80 for the four of you.", ["£52.80"], "Did someone sort out travel insurance?"],
      ["You owe him £143, that's the flight at £96 plus £38 for the cabin bag.", ["£143"], "I'm Beth, how much do I owe Ollie?"],
      ["Beth booked it on 18 December 2026. She'll collect €135 from everyone in February.", ["18 December 2026"], "When was the flat booked?"],
    ],
  },
  mairieSaintAubin: {
    text: `Commune de Saint-Aubin-sur-Loue - Infos pratiques (mise à jour : 2 décembre 2026)

MAIRIE - 4, place du Marché
Lundi, mardi, jeudi : 8h30-12h / 13h30-17h ; mercredi : 8h30-12h ; vendredi : 8h30-12h / 13h30-16h30
1er samedi du mois : 9h-11h30 (état civil seulement)
/!\\ Fermeture exceptionnelle du jeudi 24 décembre midi au lundi 4 janvier inclus. Permanence décès : 03 81 00 00 17

Cartes d'identité / passeports : uniquement sur rendez-vous, délai actuel env. 5 semaines
 - passeport adulte 86 €, 15-17 ans 42 €, moins de 15 ans 17 €
 - carte d'identité gratuite ; en cas de perte ou de vol : 25 €

DÉCHÈTERIE (route de Quingey)
 hiver (1er nov. - 31 mars) : mer. et sam. 9h-12h / 14h-17h
 été : du mardi au samedi 8h30-12h / 14h-18h
 Badge : 1er gratuit, remplacement 10 €. Au-delà de 20 passages par an : 5,50 € le passage

PÉRISCOLAIRE (tarifs au 1er janvier 2027)
| Quotient familial | Cantine (repas) | Garderie (heure) |
| < 600 | 2,90 € | 0,90 € |
| 600 - 1 100 | 4,15 € | 1,30 € |
| > 1 100 | 5,40 € | 1,75 € |
Hors commune : + 1,20 € par repas. Factures à régler sous 20 jours, majoration de 8 € ensuite.

SALLE DES FÊTES
 week-end : 260 € habitants, 430 € extérieurs. Caution 500 €. Acompte de 30 % à la réservation, solde un mois avant.

Prochain conseil municipal : jeudi 21 janvier 2027 à 20h. Enquête publique PLU du 11 janvier au 12 février 2027.
Brocante de printemps : inscriptions à partir du 1er mars, 3 € le mètre linéaire.`,
    right: [
      ["La mairie est fermée jusqu'au lundi 4 janvier inclus. Elle rouvre le mardi 5 janvier 2027 à 8h30.", "Quand est-ce que la mairie rouvre ?"],
      ["189 € en tout : deux passeports adultes à 86 €, soit 172 €, et 17 € pour votre fille. Pensez à prendre rendez-vous, il y a environ cinq semaines d'attente.", "Combien coûtent les passeports pour ma femme, moi et notre fille de 10 ans ?"],
      ["Avec un délai d'environ cinq semaines, cela mène vers le 2 février 2027. Comme la mairie est fermée jusqu'au 4 janvier, ce sera sans doute plutôt vers le 9 février.", "Si je m'y prends maintenant, j'aurai un rendez-vous pour ma carte d'identité vers quand ?"],
      ["Pour les habitants, le week-end est à 260 €. Vous versez 78 € à la réservation, puis les 182 € restants un mois avant, donc le 12 mai 2027 au plus tard. Il faut aussi une caution de 500 €.", "On habite la commune et on veut la salle des fêtes le 12 juin 2027. Qu'est-ce qu'on paie et quand ?"],
      ["Avec un quotient de 850, le repas est à 4,15 €. Pour deux enfants et quatre repas chacun, cela fait 33,20 € par semaine.", "J'ai un quotient familial de 850 et deux enfants qui mangent quatre jours à la cantine. Ça fait combien par semaine ?"],
      ["On Thursday 21 January 2027 at 8 pm. Council meetings in France are normally open to the public, so you can just go along.", "When's the next council meeting?"],
      ["En ce moment ce sont les horaires d'hiver : mercredi et samedi, de 9h à 12h et de 14h à 17h. Vous pouvez donc y aller demain, le 30 décembre. À partir du 1er avril, elle ouvre du mardi au samedi.", "La déchetterie est ouverte quand ?"],
      ["La carte est normalement gratuite, mais en cas de perte le renouvellement coûte 25 €. Il faut prendre rendez-vous, et la mairie ne rouvre que le 5 janvier.", "J'ai perdu ma carte d'identité, ça va me coûter quelque chose ?"],
      ["Non. Elle ouvre d'habitude le premier samedi du mois, donc ce serait le 2 janvier, mais elle est fermée jusqu'au 4. La prochaine permanence du samedi tombe le 6 février 2027, de 9h à 11h30, et seulement pour l'état civil.", "Est-ce que la mairie est ouverte samedi ?"],
      ["Il paierait 430 € au lieu de 260 €, soit 170 € de plus. Son acompte serait de 129 € et le solde de 301 €.", "Mon frère n'habite pas ici. Ça change quoi pour la location de la salle ?"],
      ["Les 20 premiers passages sont gratuits. Les 6 suivants coûtent 5,50 € chacun, donc 33 €.", "Je suis allé 26 fois à la déchetterie cette année, je dois combien ?"],
      ["The public inquiry on the local development plan runs from Monday 11 January to Friday 12 February 2027, so just under five weeks. During that time residents can look at the documents and leave comments.", "What's this PLU thing and when is it?"],
    ],
    wrong: [
      ["Un passeport adulte coûte 96 €. Pour les 15-17 ans, c'est 42 €, et 17 € pour les plus jeunes.", ["96 €"], "Combien coûte un passeport ?"],
      ["La brocante de printemps a lieu le dimanche 25 avril 2027. Les inscriptions ouvrent le 1er mars, à 3 € le mètre.", ["25 avril 2027"], "C'est quand, la brocante ?"],
      ["Pour un habitant, la salle coûte 260 € le week-end, avec un acompte de 88 € à la réservation.", ["88 €"], "Quel est l'acompte pour la salle des fêtes ?"],
      ["L'enquête publique dure du 11 janvier au 26 février 2027.", ["26 février 2027"], "Jusqu'à quand peut-on donner son avis sur le PLU ?"],
    ],
  },
  paystub: {
    text: `CORTLAND FREIGHT LLC                                EARNINGS STATEMENT
2280 Depot Rd, Dayton OH
Employee: Marcus T. Bell   ID 00417   Dept: Dispatch   SSN: XXX-XX-2291
Pay period: 12/06/2026 - 12/19/2026    Pay date: 12/24/2026    DD #: 104477
Filing status: Single    Pay freq: Bi-weekly (26)

EARNINGS            Rate     Hours    This period          YTD
Regular            28.50     80.00       2,280.00    58,140.00
Overtime 1.5x      42.75      6.50         277.88     4,916.25
Holiday            28.50      0.00           0.00     1,140.00
Safety bonus                                 0.00       600.00
GROSS                                    2,557.88    64,796.25

DEDUCTIONS
Federal income tax                         224.16     5,702.90
Social Security 6.2%                       158.59     4,017.37
Medicare 1.45%                              37.09       939.55
Ohio state tax                              54.20     1,377.35
Dayton city tax 2.5%                        63.95     1,619.91
401(k) 5% pre-tax                          127.89     3,239.81
Medical                                     92.00     2,392.00
Union dues                                  18.50       481.00
TOTAL DEDUCTIONS                           776.38    19,769.89
NET PAY                                 $1,781.50    45,026.36

Employer 401(k) contribution 3% (not pay)   76.74     1,943.89
PTO balance 61.40 h. Max carryover 40 h, excess is paid out at base rate with the second check in January.
** New base rate eff. 1/3/2027: $29.65 **   W-2 available online by 1/29/2027`,
    right: [
      ["You took home $1,781.50 on December 24, so just under eighteen hundred dollars. That's about 70% of your $2,557.88 gross.", "How much did I take home?"],
      ["You're paid every two weeks, so the next one should come on Thursday, January 7, 2027. It covers December 20 through January 2.", "When's my next paycheck?"],
      ["At $29.65 an hour and 2,080 hours, that's $61,672 a year before overtime. At $28.50 it was $59,280, so the raise is worth $2,392 a year.", "What will I make a year with the new rate?"],
      ["$1.15 an hour, about 4%. It kicks in on January 3, 2027, so you'll first see it in the January 21 check. For a regular 80-hour period that's $92 more before taxes.", "How big is my raise?"],
      ["6.5 hours this period at $42.75, which came to $277.88. For the whole year you're at $4,916.25, so 115 hours of overtime.", "How much overtime did I work?"],
      ["Here's where the $776.38 went:\n\n- Taxes: $537.99 (federal $224.16, Social Security $158.59, Medicare $37.09, Ohio $54.20, Dayton $63.95)\n- 401(k): $127.89\n- Medical: $92.00\n- Union dues: $18.50\n\nThat's around 30% of your gross.", "What are all these deductions?"],
      ["You have 61.4 hours and can carry over 40. The other 21.4 hours get paid out with the second January check, on January 21. At $28.50 that's $609.90 before taxes, or $634.51 if they already use the new rate.", "What happens to my unused PTO?"],
      ["$1,943.89 this year. Together with the $3,239.81 you put in yourself, that's $5,183.70 for 2026.", "How much did the company put into my 401(k)?"],
      ["It'll be online by January 29, 2027. The federal filing deadline is April 15, so you'll have plenty of time to do your taxes.", "When do I get my W-2?"],
      ["En este período, del 6 al 19 de diciembre, ganaste 2.557,88 dólares brutos y 1.781,50 netos. La diferencia, 776,38 dólares, son impuestos y otros descuentos.", "¿Cuánto me pagaron esta vez?"],
      ["With 26 checks a year, $1,781.50 works out to about $3,860 a month. This one has some overtime in it, though, so a normal month would be a little lower.", "What's my net per month, roughly?"],
      ["6% of this check would be $153.47 instead of $127.89, so about $25.60 more per paycheck. Since it comes out before income tax, your take-home would drop by a bit less than that.", "What if I put 6 percent into my 401(k) instead of 5?"],
    ],
    wrong: [
      ["Your gross for the year is $67,496.25. Of that, $58,140.00 is regular pay and $4,916.25 is overtime.", ["$67,496.25"], "How much have I made this year?"],
      ["Your next payday is Thursday, January 14, 2027.", ["January 14, 2027"], "When do I get paid next?"],
      ["Union dues are $18.50 per check, and you've paid $461 so far this year.", ["$461"], "What do I pay for the union?"],
    ],
  },
  homeInsurance: {
    text: `Fenwick Mutual Insurance
PO Box 412, Norwich NR1 3XY

Mrs J Abernethy, 22 Larch Close, Stirling FK7 0PQ
3rd December 2026
Policy no. HM/553209/04 - Home (buildings & contents)

Dear Mrs Abernethy,
YOUR HOME INSURANCE IS DUE FOR RENEWAL
Your current cover ends at 23:59 on 17 January 2027. If you're happy you don't need to do anything, we'll renew it automatically on 18 January.
   Last year you paid:       £286.40
   Your renewal price:       £324.16 (incl. 12% Insurance Premium Tax)
   or 12 monthly payments of £29.17 (total £350.04, 14.9% APR)
What's changed: the buildings sum insured goes up from £310,000 to £335,000 (index-linked). Contents £50,000 as before.
Excess: compulsory £150 (escape of water £350), plus your voluntary excess of £100.
Don't want to renew? Tell us at least 5 working days before the renewal date.
Changed your mind? You have 14 days from the start date to cancel and get a full refund. After that we charge £45 and refund the unused days.
Optional extras: legal expenses £24 a year, home emergency £51.50 a year, accidental damage £3.20 a month.
Found it cheaper? Send us a like-for-like quote by 8 January and we'll try to match it.
Claims in the last 5 years: 1 (11 Feb 2023, storm damage, £1,240 paid)
Lines open Mon-Fri 8-8, Sat 9-5, closed 25-28 December and 1 January.
Yours sincerely,
Helen Marsh, Customer Renewals`,
    right: [
      ["The price rises from £286.40 to £324.16. That's £37.76 more, or about 13%.", "How much more expensive is it getting?"],
      ["At least five working days before the renewal on 18 January 2027, so by Monday 11 January at the latest.", "By when do I have to tell them if I don't want to renew?"],
      ["In one go, if you can manage it. Twelve payments of £29.17 add up to £350.04, which is £25.88 more than the annual price of £324.16.", "Is it better to pay monthly or yearly?"],
      ["You have 14 days from the start of the new policy, so until about 1 February 2027, to cancel for a full refund. After that they keep £45 and refund the days you haven't used.", "What if I change my mind after it's renewed?"],
      ["Legal expenses are £24, home emergency £51.50 and accidental damage £38.40 over the year (£3.20 a month). That's £113.90 for all three, which would bring you to £438.06 a year.", "What would it cost with all the extras?"],
      ["£450. That's the £350 compulsory excess for escape of water plus your £100 voluntary one. For other claims it's £250 in total.", "If a pipe bursts, how much do I have to pay myself?"],
      ["Fenwick Mutual wrote to you on 3 December about your home insurance. It renews automatically on 18 January 2027 for £324.16 a year or £29.17 a month. Buildings cover goes up from £310,000 to £335,000, contents stay at £50,000. If you're happy with that, you don't have to do anything.", "What does the letter say?"],
      ["About £34.73. The £324.16 includes 12% Insurance Premium Tax, so the premium itself is £289.43.", "How much of that is tax?"],
      ["By then you'd have used 90 days, worth about £80 of the £324.16. They'd refund the other £244 or so minus the £45 fee, so you'd get roughly £199 back.", "Suppose I renew, pay for the year and cancel on 18 April. What do I get back?"],
      ["No, this Friday is New Year's Day and they're closed. You could ring on Saturday 2 January between 9 and 5, or from Monday 4 January, 8 to 8.", "Can I phone them on Friday?"],
      ["Just one in the last five years: storm damage on 11 February 2023, for which they paid out £1,240. It should drop off that five-year history in February 2028.", "Do they have any claims on file for me?"],
      ["Bei Monatszahlung 29,17 £. Wenn du einmal im Jahr 324,16 £ zahlst, sind es umgerechnet rund 27 £ im Monat.", "Was kostet mich die Versicherung im Monat?"],
    ],
    wrong: [
      ["Your current cover ends at 23:59 on 27 January 2027. If you do nothing, it renews automatically.", ["27 January 2027"], "When does my cover run out?"],
      ["Last year you paid £268.40. The new price is £324.16.", ["£268.40"], "What did I pay last year?"],
      ["Yes, they'll try to match it. You need to send them a like-for-like quote by 14 January 2027.", ["14 January 2027"], "I've found a cheaper one. Can they match the price?"],
      ["The letter is dated 13 December 2026, and the policy renews on 18 January 2027.", ["13 December 2026"], "When did they send this?"],
    ],
  },
  springCalendar: {
    text: `RIDGEMONT STATE COLLEGE, Office of the Registrar
Academic Calendar, Spring 2027 (rev. 11/16/2026, subject to change)

Jan 4 (Mon)     Offices reopen
Jan 8 (Fri)     Tuition due. $75 late fee after this date
Jan 11 (Mon)    Residence halls open, 10 am
Jan 13 (Wed)    Classes begin
Jan 18 (Mon)    MLK Day, no classes
Jan 22 (Fri)    Last day to add, or to drop with 100% refund
Feb 5           Last day for 50% refund (no refunds after)
Feb 26          Graduation applications due ($60; $95 if late)
Mar 8-12        Midterms
Mar 15-19       Spring Break
Mar 26 (Fri)    Last day to withdraw with a "W"
Apr 5           Fall registration opens: seniors. Juniors Apr 7, all others Apr 12
Apr 30 (Fri)    Last day of classes
May 3-4         Reading days
May 5-11        Final exams (none on Sunday)
May 14          Grades due, noon
May 15 (Sat)    Commencement, 10:00 a.m., Harlan Field (rain: arena)

Tuition & fees, per semester
Full time (12-18 cr): resident $4,860 / non-resident $11,340
Part time, per credit: $405 / $945
Student services fee $212. Parking $140/semester or $250/yr
Meal plans: 14/wk $2,180, 10/wk $1,865
Payment plan: 4 equal installments, first on Jan 8, then the 8th of each month, $35 set-up fee
Summer Session I starts May 24. Fall 2027: separate calendar, not yet approved.`,
    right: [
      ["Wednesday, January 13, 2027, so 15 days from now. The residence halls open two days earlier, Monday the 11th at 10 am.", "When do classes start?"],
      ["March 15 to 19, 2027. Counting the weekends, you're off from Saturday, March 13 through Sunday, March 21, and you're back in class on Monday, March 22.", "When is spring break?"],
      ["$5,072: $4,860 in tuition plus the $212 student services fee. It's due Friday, January 8, and there's a $75 fee if you're late.", "I'm a full-time resident student without a meal plan. What do I owe?"],
      ["Your $5,072 would be split into four installments of $1,268, plus a one-time $35 set-up fee, so $5,107 overall. The payments fall on January 8, February 8, March 8 and April 8.", "How would the payment plan work for me? Resident, full time, just tuition and the services fee."],
      ["Nine credits at $405 are $3,645. If you also have to pay the $212 services fee, you're at $3,857.", "What would 9 credits cost? I'm in-state."],
      ["You get everything back until Friday, January 22, and half until February 5. On full-time resident tuition, half is $2,430. After that you can still withdraw with a \"W\" until March 26, but without a refund.", "Until when can I drop out and get money back?"],
      ["May 5 through 11, 2027, Wednesday to Tuesday, with nothing on Sunday the 9th. You get two reading days before that, May 3 and 4.", "When are finals?"],
      ["If you'll be here both semesters, the annual permit: $250 instead of 2 × $140 = $280, so you save $30. For spring alone, take the $140 one.", "Which parking permit should I get?"],
      ["Es el sábado 15 de mayo de 2027 a las 10 de la mañana, en Harlan Field. La solicitud hay que entregarla a más tardar el 26 de febrero y cuesta 60 dólares, o 95 si se presenta tarde.", "¿Cuándo es la graduación y qué tengo que hacer?"],
      ["$6,480 per semester: $4,860 for residents versus $11,340 for non-residents. Over two semesters that's nearly $13,000.", "How much more do out-of-state students pay?"],
      ["Juniors can register from Wednesday, April 7, 2027. Seniors start two days before that, and everyone else on April 12.", "I'm a junior. When can I sign up for fall classes?"],
      ["Days without classes:\n\n- Monday, January 18 (MLK Day)\n- March 15-19 (spring break)\n- May 3 and 4 (reading days)\n\nGood Friday, March 26, is a normal class day, and it's also the last day to withdraw with a \"W\".", "Which days do I have off this semester?"],
    ],
    wrong: [
      ["Fall classes begin on Monday, August 23, 2027. Registration opens on April 5 for seniors.", ["August 23, 2027"], "When does the fall semester start?"],
      ["The 10-meal plan is $1,685 a semester, and the 14-meal plan is $2,180.", ["$1,685"], "What do the meal plans cost?"],
      ["The last day of classes is Friday, April 23, 2027. Finals start on May 5.", ["April 23, 2027"], "When's the last day of classes?"],
      ["Tuition is due on January 8. If you pay after that, there's an $85 late fee.", ["$85"], "What happens if I pay late?"],
      ["Applications are due February 19, 2027, and cost $60.", ["February 19, 2027"], "When do I have to apply for graduation?"],
      ["The halls open on January 11 at 10 am. A double room is $3,275 for the semester.", ["$3,275"], "How much is a dorm room and when can I move in?"],
    ],
  },
  qingheBlog: {
    text: `【公司动态】青禾茶饮2026年第三季度业绩回顾
发布时间：2026年11月18日    作者：品牌部

大家好！先说结论：三季度营收3.86亿元，同比增长24%，环比增长8%。前三季度累计营收10.52亿元。

几个数字：
· 门店总数1,248家（6月底为1,163家），其中直营312家，其余为加盟店
· 单店日均销售额约3,900元
· 净利润4,120万元，去年同期为2,950万元
· 会员人数突破2,600万
· 新品“桂花乌龙”9月8日上市，首月卖出310万杯，中杯16元，大杯19元

为什么增长？一是新店开得快，二是外卖占比从31%提高到37%，三嘛……当然是因为好喝：）

海外：新加坡首店7月26日开业，吉隆坡店预计明年春节前开业。今年海外投入不超过5,000万元。

接下来：
12月1日起全国门店启用新会员卡，充200元送30元，活动到2027年1月15日。
加盟费从2027年1月1日起由5.8万元调整为6.8万元，保证金3万元不变。年底前签约的仍按原价。
四季度目标：营收4亿元以上，全年争取突破14.5亿元。
四季度及全年业绩将于明年三月公布，具体日期另行通知。`,
    right: [
      ["三季度净利润4120万元，比去年同期的2950万元多了1170万元，增长约40%。净利率大约是10.7%。", "三季度赚了多少钱？"],
      ["第三季度营收3.86亿元，同比增长24%，环比增长8%。照这个比例推算，去年三季度大约是3.11亿元，今年二季度大约是3.57亿元。", "营收情况怎么样？"],
      ["文章没有直接写，不过可以算出来：前三季度累计10.52亿元，减去三季度的3.86亿元，上半年是6.66亿元。", "上半年营收是多少？"],
      ["现在是加盟费5.8万元加保证金3万元，一共8.8万元。从2027年1月1日起加盟费涨到6.8万元，总共就要9.8万元。想省下这1万元，得在12月31日之前签约，只剩两天了。", "我想加盟，要准备多少钱？"],
      ["充200元送30元，等于花200元买230元的东西，大约是8.7折。活动到2027年1月15日，还有17天。", "充值活动划算吗？"],
      ["三季度净增85家，从1163家增加到1248家，增长约7%。其中直营312家，正好占四分之一，其余936家是加盟店。", "新开了多少家店？"],
      ["The osmanthus oolong came out on 8 September 2026 and sold 3.1 million cups in its first month. At ¥16 for a medium and ¥19 for a large, that's at least ¥49.6 million in sales.", "How did the new drink do?"],
      ["很有希望。全年目标是14.5亿元，前三季度已经做到10.52亿元，还差3.98亿元。四季度的目标是4亿元以上，只要完成，全年就有14.52亿元。", "全年目标能完成吗？"],
      ["新加坡首店已经在2026年7月26日开业。吉隆坡店计划在明年春节前开业，2027年的春节是2月6日，所以应该就在接下来几周。今年海外投入控制在5000万元以内。", "海外有什么进展？"],
      ["Q3 revenue was 386 million yuan. At roughly 7 yuan to the dollar, that's about $55 million.", "What's the quarterly revenue in dollars?"],
      ["单店日均销售额约3900元，按30天算，一个月大约11.7万元，一年大约142万元。这是销售额，还没有扣除房租、人工和原料。", "一家店一个月大概能卖多少？"],
      ["文章只说在明年三月，也就是2027年3月，具体日期还没有公布。这篇三季度的回顾是11月18日发的。", "全年业绩什么时候公布？"],
    ],
    wrong: [
      ["三季度营收3.68亿元，同比增长24%，环比增长8%。", ["3.68亿元"], "三季度营收多少？"],
      ["四季度和全年业绩将在2027年3月18日公布。", ["2027年3月18日"], "全年业绩哪天公布？"],
      ["从2027年1月1日起，加盟费由5.8万元涨到7.5万元，保证金还是3万元。", ["7.5万元"], "加盟费要涨到多少？"],
      ["今年三季度净利润是4120万元，去年同期是2590万元。", ["2590万元"], "利润和去年比怎么样？"],
    ],
  },
  flatHandover: {
    text: `CHECK-IN / HANDOVER RECORD
Property: Flat 2, 61 Marlowe Street, Cardiff CF24 (2 bed, part furnished)
Landlord: D. Hartley, agent: Penylan Lettings (R. Shaw)    Contract holders: Aoife Brennan, Tom Lister
Date: Monday 14 December 2026, 2.15 pm - 3.05 pm

Contract: fixed 12 months 14/12/26 to 13/12/27, rent £1,150 pcm due on the 14th
Deposit £1,326.92 (= 5 weeks), paid 9 Dec, to be registered with the DPS within 30 days of receipt
First month's rent rec'd 11/12
Meters: Electricity (under stairs) 23817.4 kWh / Gas (outside box) 06642 m3 / Water 318 m3
Keys: 2 x front door, 2 x flat, 1 x mailbox, 1 fob. Replacement £12 per key, fob £35

Hall: scuffs L/H wall, otherwise ok
Living room: carpet worn near window, burn mark 2 cm by radiator (was there before)
Kitchen: oven clean. Extractor fan NOT working, agent to repair by 22 December. Fridge seal torn, landlord will replace the fridge in Jan.
Bathroom: mould on sealant, to be re-done within 3 weeks
Bedroom 1: blind missing. Tenants may buy one, up to £60, and take it off the next rent
Bedroom 2: ok, mattress new (Nov 2026, £249)
Smoke alarms x2 + CO alarm tested, OK

Agreed extras: shed in the yard £15 a month from 1 January
Bins: black every Thursday, green every other Thursday, next green 17 Dec
Corrections to this record in writing within 7 days, i.e. by 21 December
First inspection approx. 3 months after move-in, 24 hrs' notice
Notice: 2 months in writing to the end of the term. Break clause after 6 months (1 month's notice)
Signed: A. Brennan    T Lister    R Shaw`,
    right: [
      ["The agent was meant to repair it by 22 December 2026, so it's a week overdue. I'd send Penylan Lettings a short reminder in writing.", "When are they fixing the extractor fan?"],
      ["Your rent of £1,150 is due on Thursday 14 January 2027. The shed adds £15 a month from 1 January, and if you've bought a blind you can take off up to £60. With both, that makes £1,105.", "What do we have to pay in January?"],
      ["It's £1,326.92, which is five weeks' rent. You paid it on 9 December, so it has to be registered with the DPS by 8 January 2027.", "How much was the deposit and when does it have to be protected?"],
      ["£575 each for the rent, or £582.50 each once the shed is added.", "Tom and I split everything down the middle. What's my share per month?"],
      ["Within three weeks of the handover, so by Monday 4 January 2027.", "When will the bathroom sealant be done?"],
      ["Green goes out every other Thursday. The last one was 17 December, so the next is this Thursday, 31 December, and then 14 January. Collections sometimes shift around New Year, so it's worth checking with the council.", "When's the green bin collected?"],
      ["There's a break clause after six months, so from 14 June 2027, with one month's notice. Otherwise the contract runs to 13 December 2027, and you'd have to give notice by 13 October 2027.", "When can we move out at the earliest?"],
      ["£2,476.92 altogether: the £1,326.92 deposit and the first month's rent of £1,150. That's £1,238.46 for each of you.", "How much have we paid so far?"],
      ["The fob is £35 and keys are £12 each, so £59 for the lot. Tell the agent soon, just in case someone finds them.", "I've lost the fob, my front door key and my flat key. What will that cost me?"],
      ["Taken on 14 December 2026:\n\n- Electricity: 23817.4 kWh\n- Gas: 06642 m³\n- Water: 318 m³\n\nSend them to your suppliers if you haven't already.", "What were the meter readings when we moved in?"],
      ["13 800 £ par an, soit 12 fois 1 150 £, sans compter l'abri de jardin à 15 £ par mois. Par semaine, cela fait environ 265 £.", "Quel est le loyer annuel ?"],
      ["Yes, and it's all on record: scuffs in the hall, worn carpet and a 2 cm burn mark in the living room, a torn fridge seal and mould on the bathroom sealant. Written corrections had to be in by 21 December, so for anything that's missing, take dated photos now and email them to the agent anyway.", "Was anything damaged already when we got the flat?"],
    ],
    wrong: [
      ["The first inspection is on 18 March 2027. They have to give you 24 hours' notice.", ["18 March 2027"], "When's the first inspection?"],
      ["The deposit is £1,362.92, and you paid it on 9 December.", ["£1,362.92"], "What deposit did we pay?"],
      ["The handover was on Wednesday 16 December 2026, from 2.15 to 3.05 pm.", ["16 December 2026"], "When did we get the keys?"],
      ["The shed in the yard is £25 a month, starting on 1 January.", ["£25"], "What are we paying for the shed?"],
      ["The landlord is replacing it in January because the seal is torn. The new one costs £379, which he pays.", ["£379"], "What's happening with the fridge?"],
      ["The contract runs until 30 November 2027. You have to give two months' notice in writing.", ["30 November 2027"], "How long does our contract run?"],
    ],
  },
  dentistEstimateDe: {
    text: `Zahnarztpraxis Dr. Miriam Kolb · Lindenstraße 14 · 79098 Freiburg
Heil- und Kostenplan Nr. 1187
Patient: Jonas Wehrle, geb. 17.03.1984
Ausgestellt am: 11.12.2026
Befund: Zahn 36 stark zerstört. Die Wurzelbehandlung wurde am 19.11.2026 abgeschlossen und ist nicht Teil dieses Plans.
Geplante Versorgung: Vollkeramikkrone Zahn 36

Zahnärztliches Honorar (GOZ)              412,60 €
Zahnärztliches Honorar (BEMA)             168,25 €
Material- und Laborkosten, geschätzt      498,00 €
Voraussichtliche Gesamtkosten           1.078,85 €
abzüglich Festzuschuss der Krankenkasse  -287,40 €
Voraussichtlicher Eigenanteil             791,45 €

Hinweise:
Dieser Plan ist ab Ausstellung sechs Monate gültig. Er liegt der Krankenkasse seit dem 14.12.2026 zur Genehmigung vor.
Die Laborkosten können um bis zu 15 % höher ausfallen.
Der Eigenanteil kann in sechs zinsfreien Monatsraten bezahlt werden.
Termin Präparation: Dienstag, 19.01.2027, 8:30 Uhr. Das Einsetzen der Krone folgt etwa zwei Wochen später.
Termine bitte mindestens 24 Stunden vorher absagen, sonst berechnen wir 45 € Ausfallgebühr.
Letzte professionelle Zahnreinigung: 08.07.2026 (94,00 €).`,
    right: [
      ["Dein Eigenanteil liegt voraussichtlich bei 791,45 €. Insgesamt kostet die Krone 1.078,85 €, davon übernimmt die Kasse 287,40 €.", "Was muss ich da selber zahlen?"],
      ["Sechs Monate ab Ausstellung, also bis zum 11. Juni 2027.", "Wie lange gilt der Plan?"],
      ["Ja, in sechs zinsfreien Monatsraten. Bei deinem Eigenanteil wären das rund 132 € im Monat.", "Kann ich das auch in Raten zahlen?"],
      ["Am Dienstag, 19. Januar 2027, um 8:30 Uhr. Da wird der Zahn für die Krone vorbereitet.", "Wann ist mein nächster Termin?"],
      ["Etwa zwei Wochen nach dem ersten Termin, also um den 2. Februar 2027 herum. Ein fester Termin dafür steht noch nicht im Plan.", "Und wann ist die Krone dann endlich drin?"],
      ["Das Labor darf bis zu 15 % teurer werden, das wären höchstens 74,70 € mehr. Dann läge dein Eigenanteil bei 866,15 €.", "Wie teuer kann es schlimmstenfalls für mich werden?"],
      ["94 €, das war am 8. Juli 2026.", "Was hab ich für die letzte Zahnreinigung bezahlt?"],
      ["Dann wird eine Ausfallgebühr von 45 € fällig. Wenn du mindestens 24 Stunden vorher absagst, kostet es nichts.", "Was passiert, wenn ich den Termin verschwitze?"],
      ["Crown for tooth 36, estimated total €1,078.85. The insurance pays €287.40, which leaves about €791.45 for us. The first appointment is on 19 January 2027 at 8:30 am.", "Übersetz mir das Wichtigste ins Englische, für meine Frau."],
      ["Nein. Die Wurzelbehandlung war schon am 19. November 2026 fertig und gehört nicht zu diesem Plan. Hier geht es nur um die Krone.", "Ist die Wurzelbehandlung da mit drin?"],
    ],
    wrong: [
      ["Ja, die Genehmigung der Krankenkasse ist am 23. Dezember 2026 gekommen.", ["23. Dezember 2026"], "Hat die Kasse das schon genehmigt?"],
      ["Dein Eigenanteil beträgt voraussichtlich 719,45 €, den Rest von 287,40 € zahlt die Kasse.", ["719,45 €"], "Wie hoch ist mein Eigenanteil?"],
      ["Deine Zusatzversicherung übernimmt davon 520 €. Für dich bleiben dann noch 271,45 €.", ["520 €","271,45 €"], "Und was zahlt meine Zusatzversicherung dazu?"],
      ["Die Nachkontrolle ist am 9. März 2027 um 9 Uhr.", ["9. März 2027"], "Wann muss ich danach zur Kontrolle?"],
    ],
  },
  customsNotice: {
    text: `PARCELINE UK
There is a customs charge to pay on your parcel

Date of this notice: Monday 21 December 2026
Reference: PL 4471 9032 6 GB
Addressee: Ms H. Oyelaran, 8 Tanner's Row, Leeds
Sender: Northfold Wool Co., Halifax, Canada
Contents: 1 blanket, 2 scarves. Declared value CAD 312.00 (£168.48)
Arrived at Langley: 17 December 2026

Customs duty (12% of value)               £20.22
Import VAT (20% of value plus duty)       £37.74
Handling fee                               £8.00
TOTAL TO PAY                              £65.96

You can pay on our website, by phone or at any depot.
We keep your parcel for 21 days from the date of this notice. If the charge has not been paid by then, it goes back to the sender.
Storage is free up to and including 4 January 2027. From 5 January 2027 we add £1.20 for every day, up to and including the day you pay.
Once you have paid we deliver within 2 working days. Saturday delivery costs £4.50 extra.
Think the charge is wrong? Pay first, then ask for a refund on form BR 286 within 12 months of the date of this notice.`,
    right: [
      ["You owe £65.96, and they need it by Monday 11 January 2027, 21 days after the notice. Pay by 4 January and there's no storage on top.", "how much do I have to pay and by when?"],
      ["Three things:\n- customs duty: £20.22\n- import VAT: £37.74\n- handling fee: £8.00", "What is this charge made up of?"],
      ["It reached Langley on 17 December, and they wrote to you on the 21st.", "When did it get to the UK?"],
      ["You'd pay for seven days of storage, so £8.40 more. That makes £74.36 instead of £65.96.", "What if I leave it till the very last day?"],
      ["By Thursday, 31 December. They deliver within two working days of payment.", "If I pay today, when will I have it?"],
      ["Yes, for an extra £4.50.", "Can they bring it on a Saturday?"],
      ["Not quite, you'd be £5.96 short. The total is £65.96.", "I've got £60 left on that card, is it enough?"],
      ["CAD 312.00, which they've converted to £168.48. That's for a blanket and two scarves.", "What did they say it was worth?"],
      ["Pay it first, then claim the money back on form BR 286. You have 12 months from 21 December 2026 to do that.", "I think they've got this wrong, what can I do?"],
      ["I can't say for certain, but the figures hold together: 12% duty on £168.48 is £20.22, and the three items do add up to £65.96. To be safe, type in the website address yourself or pay at a depot.", "Is this a scam?"],
    ],
    wrong: [
      ["The total is £56.96, including the £8.00 handling fee.", ["£56.96"], "what's the total on this?"],
      ["Northfold Wool posted it in Halifax on 9 December 2026.", ["9 December 2026"], "When did they send it off?"],
      ["Yes, a little. The handling fee went up from £6.50 to £8.00.", ["£6.50"], "Has the handling fee gone up?"],
      ["They'll send it back on 15 January 2027, and you'd be charged £11.75 for the return.", ["15 January 2027","£11.75"], "What happens if I just ignore it?"],
    ],
  },
  phoneOffer: {
    text: `Home > Phones > Offers
WINTER DEAL · Halden X2 128 GB, graphite
Fernlight Unlimited Lite, 24-month contract

£29 a month   (was £36 a month)
£49 upfront
Offer ends 10 January 2027 at 23:59

What you get: unlimited UK calls and texts, 60 GB of 5G data a month, up to 20 GB of it in the EU
Extra data: 40 GB for £4 a month
Screen insurance: £6.50 a month, cancel any time
Free case worth £24.99 while stocks last
[Add to basket]  [Compare]

Rather keep it separate? Halden X2 on its own: £429. SIM only, 60 GB: £13 a month, 30-day plan.

The small print
Your monthly price goes up by £1.80 on 1 April each year, starting on 1 April 2027.
After 24 months the price drops to £19 a month until you leave or upgrade.
If you leave before the 24 months are up, an early exit charge applies. See our full terms.
Order before 8 pm Monday to Friday and we deliver the next working day.
You can change your mind within 14 days of delivery.
Other colours and sizes coming soon.`,
    right: [
      ["£745 over the two years: 24 payments of £29 plus the £49 upfront. The yearly price rises in April come on top of that.", "what does this cost me altogether?"],
      ["Only just. £429 for the phone plus two years of SIM only at £13 is £741, so £4 less than the contract, before any price rises. You'd be free to leave every 30 days, though.", "Would it be cheaper to buy the phone and get a SIM only?"],
      ["Until Sunday 10 January 2027, just before midnight. That gives you 12 days.", "How long is this offer on for?"],
      ["If you order before 8 pm it comes tomorrow, Wednesday 30 December. You could then send it back until 13 January.", "If I order it tonight, when does it get here and how long can I send it back?"],
      ["£6.50 a month, and you can cancel it whenever you like.", "how much is the insurance"],
      ["It goes up by £1.80 every April. So you'd pay £30.80 from 1 April 2027 and £32.60 from 1 April 2028.", "What's this about the price going up?"],
      ["The price drops to £19 a month, and stays there until you leave or upgrade.", "What happens after the two years?"],
      ["Yes, it was £36 a month before and is £29 now.", "Is that actually cheaper than it was?"],
      ["Here's the gist:\n- Halden X2 with 60 GB of data, 24-month contract\n- £29 a month and £49 upfront\n- up by £1.80 a month each April\n- offer ends on 10 January", "sum this up for me"],
      ["60 GB a month, of which up to 20 GB in the EU. If that's too little, another 40 GB costs £4 a month.", "How much data do I get, and can I get more?"],
    ],
    wrong: [
      ["The 256 GB version is £37.50 a month with £79 upfront.", ["£37.50","£79"], "What's the bigger one with more storage?"],
      ["Screen insurance is £5.60 a month and you can cancel any time.", ["£5.60"], "What's the insurance on this?"],
      ["You'd have to pay an early exit charge of £160.", ["£160"], "What does it cost me if I want out after a year?"],
    ],
  },
  parishBulletinIt: {
    text: `PARROCCHIA DI SAN BIAGIO - Foglio settimanale
Domenica 27 dicembre 2026, Santa Famiglia

ORARI DELLE FESTE
Giovedì 31 dicembre: ore 18.00 Messa di ringraziamento e Te Deum
Venerdì 1 gennaio 2027: Messe alle 10.30 e alle 18.00 (non si celebra quella delle 8.00)
Mercoledì 6 gennaio, Epifania: Messa alle 10.30; alle 15.30 arrivo dei Magi e benedizione dei bambini

CAMPO INVERNALE RAGAZZI, Folgaria, 2-5 gennaio
Quota 165 € (secondo fratello 140 €). Acconto di 50 € all'iscrizione, saldo in segreteria entro mercoledì 30 dicembre.

CORSO FIDANZATI
Otto incontri, ogni venerdì alle 20.45 a partire dal 15 gennaio. Contributo 40 € a coppia.

FESTA DEL PATRONO
Mercoledì 3 febbraio, ore 18.00: Messa e benedizione della gola.
Sabato 6 febbraio, ore 19.30: cena in oratorio, adulti 18 €, bambini 10 €. Iscrizioni entro il 27 gennaio.

CARITAS: distribuzione dei pacchi il secondo e il quarto sabato del mese, ore 9.30-11.30.

TETTO DELLA CHIESA: il preventivo è di 86.400 €. La diocesi contribuisce con 35.000 €, finora abbiamo raccolto 28.750 € (di cui 2.315 € l'8 dicembre). I lavori cominceranno dopo Pasqua (28 marzo 2027).
BENEDIZIONE DELLE FAMIGLIE: il calendario delle vie uscirà più avanti.`,
    right: [
      ["Venerdì 1 gennaio ci sono due Messe, alle 10.30 e alle 18.00. Quella delle 8.00 non c'è.", "A che ora è la messa a Capodanno?"],
      ["Mancano ancora 22.650 €. Il preventivo è di 86.400 €, la diocesi ne mette 35.000 e finora la parrocchia ne ha raccolti 28.750.", "Quanto manca per il tetto?"],
      ["Se hai già versato l'acconto di 50 €, restano 115 €. Vanno pagati in segreteria entro domani, 30 dicembre.", "Quanto devo ancora dare per il campo di Luca?"],
      ["L'ultimo incontro è venerdì 5 marzo 2027: sono otto venerdì di fila a partire dal 15 gennaio.", "Quando finisce il corso fidanzati?"],
      ["Sabato 6 febbraio alle 19.30, in oratorio. Costa 18 € per gli adulti e 10 € per i bambini, e bisogna iscriversi entro il 27 gennaio.", "Quand'è la cena del patrono e quanto costa?"],
      ["A gennaio sabato 9 e sabato 23, dalle 9.30 alle 11.30.", "In che giorni danno i pacchi della Caritas il mese prossimo?"],
      ["Per il secondo fratello la quota è di 140 € invece di 165.", "Se mando anche la sorella pago lo stesso?"],
      ["Le cose da segnare:\n- 30 dicembre: saldo del campo invernale\n- 31 dicembre, ore 18: Te Deum\n- 1 gennaio: Messe alle 10.30 e alle 18\n- 6 gennaio, ore 15.30: arrivo dei Magi", "Riassumimi quello che c'è nei prossimi giorni."],
      ["Dopo Pasqua, che nel 2027 cade il 28 marzo. Una data precisa ancora non c'è.", "Quando partono i lavori in chiesa?"],
      ["2.315 €. In tutto sono arrivati a 28.750 €.", "Quanto hanno raccolto l'8 dicembre?"],
    ],
    wrong: [
      ["La quota del campo è di 156 €, con 50 € di acconto.", ["156 €"], "Quanto costa il campo invernale?"],
      ["Alla Messa di Natale sono stati raccolti 1.870 €.", ["1.870 €"], "E a Natale quanto hanno raccolto?"],
      ["Da voi il parroco passa il 18 febbraio, nel pomeriggio.", ["18 febbraio"], "Quando viene il prete a benedire casa?"],
    ],
  },
  carRepairLog: {
    text: `VOLVO 240 ESTATE - my repair log
Bought 14/06/2009 from Mr Pickering, £1,150, 148,200 miles

02/07/2009  timing belt, water pump. Garside's. £285.00. 148,900 mi
19/03/2011  clutch, flywheel skimmed. Garside's. £412.50. 163,400 mi
08/11/2012  front struts, wheel alignment. Halloran Motors. £338.00. 174,050 mi
23/05/2014  timing belt again. Garside's. £240.00. 186,300 mi
11/02/2016  exhaust from the cat back. Kwikpipe. £196.80
30/08/2018  radiator and hoses, did it myself, parts £131.40
17/04/2021  both sills welded for the MOT. Thorne Bodyworks. £620.00. 214,700 mi
05/09/2023  timing belt, tensioner, cam seal. Garside's. £365.00. 221,900 mi
26/01/2026  MOT passed, advisory on front discs. £54.85
12/03/2026  front discs and pads. Garside's. £228.40. 231,150 mi
10/10/2026  oil and filter, did it myself. £42.00. 234,600 mi

Remember:
Timing belt every 50,000 miles or 5 years, whichever comes first!! (was way late last time)
Oil and filter every 6 months. MOT every year.
Insurance: Heritage Plus, £187 a year, renews 14 June. Agreed value £4,500.
Rear bushes are getting noisy, ask Garside's for a quote. Battery getting weak too.`,
    right: [
      ["By 26 January 2027, a year after the last one. That's four weeks from today.", "When is the MOT due?"],
      ["£365.00 at Garside's, on 5 September 2023. That included the tensioner and the cam seal.", "what did I pay for the last timing belt?"],
      ["Yes, £125 more. In May 2014 you paid £240.00, in September 2023 it was £365.00, but that time they did the tensioner and a seal as well.", "Was the last belt more than the one before?"],
      ["By 5 September 2028, or at 271,900 miles if you get there sooner.", "And when does the belt need doing again?"],
      ["Going by the log, £325.25 on repairs and upkeep: £54.85 for the MOT, £228.40 for the front brakes and £42.00 for the oil change. The £187 insurance isn't in that.", "How much have I spent on the Volvo this year?"],
      ["On 14 June 2009, from Mr Pickering. You paid £1,150 for it.", "When did I buy this car?"],
      ["Welding the sills: £620.00 at Thorne Bodyworks on 17 April 2021. The clutch comes second at £412.50.", "What was the most expensive repair so far?"],
      ["On 19 March 2011, at 163,400 miles. Garside's did it and skimmed the flywheel too.", "When was the clutch done?"],
      ["It renews on 14 June and costs £187 a year. The agreed value is £4,500.", "what's the story with the insurance?"],
      ["You did that yourself on 30 August 2018. The parts came to £131.40.", "Who did the radiator?"],
    ],
    wrong: [
      ["The brake fluid was last changed on 21 September 2019.", ["21 September 2019"], "When did I last change the brake fluid?"],
      ["Thorne Bodyworks welded both sills on 17 April 2012 for £620.00.", ["17 April 2012"], "When were the sills welded?"],
      ["Garside's quoted £265 for the rear bushes.", ["£265"], "What will the rear bushes cost?"],
      ["You fitted a new battery on 3 December 2022, it was £94.99.", ["3 December 2022","£94.99"], "How old is the battery?"],
    ],
  },
  holidayFlatRules: {
    text: `CASA DO FAROL, flat 2B, Rua da Ponte 31, Tavira
House rules and information for your stay
Guests: Priya Raman, 2 adults, 1 child (6)

Check-in: Friday 12 February 2027, from 4 pm
Check-out: Friday 19 February 2027, by 10.30 am. Please leave the keys on the kitchen table.
Rent: 7 nights at €74 = €518. Final cleaning: €55.
Booking deposit received on 3 December 2026: €150, thank you! The balance is due 4 weeks before arrival.
Security deposit: €200 in cash on arrival. You get it back within 7 days of check-out if nothing is broken.
Tourist tax: €2 per adult per night, in cash on arrival.
Arriving after 9 pm: €25 for late check-in. Please ring Duarte an hour before.
Garage space: €8 a day, pay by card at the barrier.
Lost key: €35.
Cancelling is free up to 30 days before arrival. After that we keep half the rent.

Quiet hours from 10 pm to 8 am. No smoking indoors, the balcony is fine.
Pets only if agreed with us beforehand.
Rubbish is collected on Tuesday and Friday mornings, bins go out the evening before.
The water will be off on Monday 15 February from 9 to 12 (work on the pipes).
The roof pool is closed in winter.`,
    right: [
      ["€423 is still open: €518 rent plus €55 cleaning, less the €150 you've paid. It's due by 15 January 2027.", "How much do I still have to pay, and when?"],
      ["€228: the €200 security deposit, plus €28 tourist tax for the two of you.", "How much cash do we need to bring?"],
      ["Until 13 January 2027. After that they keep half the rent, which is €259.", "Until when can we still cancel?"],
      ["Within a week of leaving, so by 26 February at the latest, provided nothing is broken.", "When do we get the security deposit back?"],
      ["By 10.30 in the morning on Friday 19 February. Leave the keys on the kitchen table.", "when do we have to be out"],
      ["It could be. Check-in after 9 pm costs €25, and you'd need to ring Duarte an hour before you get there.", "Our plane lands at half past eight in the evening, is that a problem?"],
      ["Yes, one thing: the water is off on Monday 15 February from 9 to 12.", "Anything going on in the building while we're there?"],
      ["Yes, there's a garage space for €8 a day. You pay by card at the barrier.", "Can we park there?"],
      ["You'd have to pay €35 for it.", "What if we lose the key?"],
      ["Short version:\n- arrive on 12 February from 4 pm, leave on 19 February by 10.30 am\n- bring the €200 security deposit in cash\n- quiet from 10 pm to 8 am, no smoking indoors\n- bins out on Monday and Thursday evening", "Sum up the rules for my husband."],
    ],
    wrong: [
      ["Yes, a dog is allowed for €65 per stay.", ["€65"], "Can we bring the dog?"],
      ["The roof pool opens again on 27 March 2027.", ["27 March 2027"], "When does the pool open?"],
    ],
  },
  jobAdvertJa: {
    text: `【正社員募集】図書室スタッフ(みなと文化センター)
掲載日:2026年12月18日
仕事内容:窓口対応、資料の整理、読み聞かせ会の企画
雇用形態:正社員(試用期間3か月、その間の月給は21万円)
勤務開始日:2027年4月1日(木)
給与:月給23万5,000円~29万8,000円(経験・資格による)
賞与:年2回(6月・12月)、昨年度の実績は合計3.5か月分
手当:通勤手当 月2万円まで、住宅手当 月1万5,000円、司書資格手当 月8,000円
勤務時間:9:00~18:00(休憩60分)、残業は月10時間ほど
休日:週休2日、年間休日118日
応募締切:2027年1月22日(金)必着
応募方法:履歴書と職務経歴書を郵送またはメールで送付
書類選考の結果:締切から10日以内にメールで連絡
一次面接:2027年2月9日(火)または10日(水)
最終面接:2月下旬(日程は個別に連絡)
問い合わせ:採用担当 岸本(12月29日~1月3日は休み)`,
    right: [
      ["2027年1月22日(金)必着です。あと24日あります。", "締め切りいつだっけ?"],
      ["月給は23万5,000円から29万8,000円で、経験と資格で決まります。最初の3か月は試用期間なので21万円です。", "給料はどのくらい?"],
      ["締切から10日以内なので、遅くとも2月1日(月)までにはメールが来るはずです。", "書類の結果はいつわかるの?"],
      ["一次面接は2月9日(火)か10日(水)です。最終面接は2月下旬で、日程は個別に連絡があります。", "面接はいつ?"],
      ["6月30日までです。4月1日から3か月なので、7月1日から通常の月給になります。", "試用期間っていつまで?"],
      ["今日はつながらないと思います。12月29日から1月3日までお休みなので、1月4日(月)以降にかけてください。", "今から電話して聞いてもいいかな"],
      ["通勤手当が月2万円まで、住宅手当が月1万5,000円、司書の資格があればさらに月8,000円つきます。", "手当は何がつくの?"],
      ["ポイントはこの4つです。\n・図書室の正社員、2027年4月1日から勤務\n・月給23万5,000円~29万8,000円、賞与は年2回\n・応募は1月22日必着\n・一次面接は2月9日か10日", "要点だけ教えて"],
      ["条件しだいです。下限なら今より5,000円下がり、上限の29万8,000円なら5万8,000円上がります。", "今の月給が24万円なんだけど、上がる?"],
    ],
    wrong: [
      ["最終面接は2027年2月24日(水)です。", ["2027年2月24日"], "最終面接の日はいつ?"],
      ["月給は23万5,000円から28万9,000円です。", ["28万9,000円"], "月給はいくらからいくらまで?"],
      ["残業代は固定で月3万4,000円つきます。", ["3万4,000円"], "残業代はいくら出るの?"],
    ],
  },
  cornExchangeWiki: {
    text: `Ardmoor Corn Exchange
From Openpedia, the free encyclopedia

The Ardmoor Corn Exchange is a Grade II* listed building in Ardmoor, Northumberland. It is now used as a concert hall and market.

History
The hall was designed by Edwin Tranter. The foundation stone was laid on 4 May 1861 and the building opened on 12 October 1863. It had been estimated at £6,550 but cost £8,450.[1] On the night of 23 February 1904 a fire destroyed the roof. Repairs cost £3,120, and the hall reopened on 9 September 1905.[2]
The town council bought the building in 1947 for £11,000. It closed on 30 June 1978, and a plan to pull it down was dropped in 1981 after 14,000 people had signed a petition.[3]

Restoration
Between 1996 and 1999 the hall was restored for £4.2 million, of which £2.9 million came from the Heritage Lottery Fund and the rest from the council. It reopened on 17 April 1999.
A second phase costing £6.75 million, with a new roof and a lift, began on 8 January 2025 and is expected to be finished in late 2027.[4]

Events
The Ardmoor Beer and Brass Festival has taken place in the hall every year since 2001, on the last weekend of September. In 2026 a day ticket was £14 and a weekend ticket £24.
Guided tours are held on the first Saturday of every month (£7.50, under-16s free).`,
    right: [
      ["It opened on 12 October 1863, so it's 163 years old. They'd started building in May 1861.", "How old is this place?"],
      ["Yes, by £1,900. The estimate was £6,550 and in the end it cost £8,450.", "Did it go over budget when they built it?"],
      ["On the night of 23 February 1904. The roof was lost, and the hall didn't open again until 9 September 1905.", "When was the fire?"],
      ["Roughly £11 million: £4.2 million up to 1999 and £6.75 million for the work going on now.", "How much have they spent doing it up, all in?"],
      ["This Saturday, 2 January 2027. Tours are always on the first Saturday of the month and cost £7.50. Under-16s go free.", "When's the next tour?"],
      ["Most of it came from the Heritage Lottery Fund: £2.9 million out of £4.2 million. The council paid the other £1.3 million.", "Who paid for the restoration in the nineties?"],
      ["It's always the last weekend of September, so in 2027 that's the 25th and 26th.", "When is the beer festival next year?"],
      ["This year a day ticket was £14 and a weekend ticket £24. There are no prices for 2027 in the article yet.", "And what are the tickets?"],
      ["It shut on 30 June 1978, and then there was a plan to pull it down. 14,000 people signed a petition, and in 1981 the plan was dropped.", "Why did they nearly knock it down?"],
      ["Farmers used to sell their grain there, from 1863 on. In 1904 the roof burned down, and in 1978 the hall was closed. People in the town saved it, and since 1999 there's music in it again.", "Tell it to my daughter in a few easy sentences."],
    ],
    wrong: [
      ["The second phase will be finished on 15 October 2027.", ["15 October 2027"], "When exactly will the building work be done?"],
      ["It opened on 12 October 1836.", ["12 October 1836"], "When did it open?"],
      ["Edwin Tranter was paid £340 for the design.", ["£340"], "What did the architect get for it?"],
      ["The council bought it on 3 March 1947 for £17,000.", ["3 March 1947","£17,000"], "When did the council buy it and what did they pay?"],
    ],
  },
  dinnerBillThread: {
    text: `Subject: Friday's dinner

From: Tom Beckett, Sun 20 Dec 2026, 11:14
To: Aisha, Marek, Rosa
Morning all, lovely evening on Friday! I put the whole bill at Lanterna on my card, it was £186.40 including 12.5% service. Split four ways that's £46.60 each.

From: Aisha Noor, Sun 20 Dec 2026, 12:02
Thanks Tom! I didn't have any wine though, could you take that off mine? It was £39 on the receipt, service and all.

From: Marek Zielinski, Mon 21 Dec 2026, 09:30
Fair enough, let's split the wine between the three of us who drank it. Tom, I gave you £20 in cash at the table, don't forget. And I paid the taxi home for Tom, Rosa and me, £22.50.

From: Tom Beckett, Tue 22 Dec 2026, 18:47
Right you are: wine by three, everything else by four. Could you send me your share by Monday 4 January? My card bill goes out on the 7th.
We also still owe Rosa for the theatre tickets she bought on 10 November, £31 each.
Same again on Friday 29 January? Aisha, could you ring them and see if they have a table?`,
    right: [
      ["£49.85. That's £36.85 for a quarter of everything but the wine, plus £13 for your third of the wine.", "So what do I owe Tom for the dinner? I'm Rosa."],
      ["£36.85 instead of £46.60, because she didn't drink any wine.", "How much does Aisha have to pay?"],
      ["For the dinner he still owes Tom £29.85. His share is £49.85, and he gave Tom £20 in cash on the night.", "What about Marek?"],
      ["£186.40, with 12.5% service already in it. Tom paid by card.", "How much was the whole bill?"],
      ["By Monday 4 January. His card bill goes out on the 7th.", "When does Tom want the money?"],
      ["On Friday 18 December, at Lanterna.", "When was that dinner again?"],
      ["Tom suggested Friday 29 January, but nothing is booked as far as I can see. He asked Aisha to ring the restaurant.", "When are we meeting next?"],
      ["Marek did, £22.50 for him, Tom and you.", "Who paid for the taxi?"],
      ["Hi Tom, thanks for sorting this out. I'll send you the £49.85 tomorrow, 30 December. The 29th of January works for me! Rosa", "Write Tom a short answer that I'll pay tomorrow and that the date is fine."],
    ],
    wrong: [
      ["Aisha has booked a table for Saturday 13 February.", ["13 February"], "Has Aisha got us a table?"],
      ["Your share comes to £48.95.", ["£48.95"], "What's my share of the dinner with the wine? I'm Rosa."],
      ["Yes, Marek transferred the rest to Tom on 27 December 2026.", ["27 December 2026"], "Has Marek paid up yet?"],
    ],
  },
  yearlyMinutes: {
    text: `Minutes of the yearly meeting of the neighbourhood house. Present were all eight members of the board. The meeting began at six and ended at ten.

Point 1: the roof of the shed. Fatma reported that the costs so far are 540 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Bo reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Fatma takes care of it by Monday of next week, that Bo checks the bill, and that the board hears about it again at the next meeting.

Point 2: the bicycle stand. Bo reported that the costs so far are 720 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Goran reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Bo takes care of it by Monday of next week, that Goran checks the bill, and that the board hears about it again at the next meeting.

Point 3: the summer party. Fatma reported that the costs so far are 110 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Fatma takes care of it by Friday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.

Point 4: the lending desk. Deniz reported that the costs so far are 150 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Ana reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Deniz takes care of it by Thursday of next week, that Ana checks the bill, and that the board hears about it again at the next meeting.

Point 5: the noise in the stairwell. Goran reported that the costs so far are 340 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Ana reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Goran takes care of it by Monday of next week, that Ana checks the bill, and that the board hears about it again at the next meeting.

Point 6: the new projector. Goran reported that the costs so far are 760 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Ana reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Goran takes care of it by Monday of next week, that Ana checks the bill, and that the board hears about it again at the next meeting.

Point 7: the garden beds. Deniz reported that the costs so far are 840 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Fatma reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Deniz takes care of it by Friday of next week, that Fatma checks the bill, and that the board hears about it again at the next meeting.

Point 8: the insurance. Ana reported that the costs so far are 780 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Ana takes care of it by Thursday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.

Point 9: the member list. Ana reported that the costs so far are 90 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Bo reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Ana takes care of it by Friday of next week, that Bo checks the bill, and that the board hears about it again at the next meeting.

Point 10: the winter coats. Carla reported that the costs so far are 570 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Hanna reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Carla takes care of it by Tuesday of next week, that Hanna checks the bill, and that the board hears about it again at the next meeting.

Point 11: the coffee machine. Bo reported that the costs so far are 430 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Bo takes care of it by Friday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.

Point 12: the notice board. Carla reported that the costs so far are 780 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Ana reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Carla takes care of it by Friday of next week, that Ana checks the bill, and that the board hears about it again at the next meeting.

Point 13: the old piano. Deniz reported that the costs so far are 160 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Carla reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Deniz takes care of it by Friday of next week, that Carla checks the bill, and that the board hears about it again at the next meeting.

Point 14: the parking spaces. Bo reported that the costs so far are 110 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Bo takes care of it by Friday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.

Point 15: the reading lamps. Deniz reported that the costs so far are 910 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Hanna reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Deniz takes care of it by Friday of next week, that Hanna checks the bill, and that the board hears about it again at the next meeting.

Point 16: the music evening. Goran reported that the costs so far are 440 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Hanna reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Goran takes care of it by Thursday of next week, that Hanna checks the bill, and that the board hears about it again at the next meeting.

Point 17: the recycling bins. Hanna reported that the costs so far are 420 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Carla reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Hanna takes care of it by Tuesday of next week, that Carla checks the bill, and that the board hears about it again at the next meeting.

Point 18: the website. Carla reported that the costs so far are 350 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Fatma reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Carla takes care of it by Monday of next week, that Fatma checks the bill, and that the board hears about it again at the next meeting.

Point 19: the emergency lights. Emil reported that the costs so far are 670 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Hanna reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Emil takes care of it by Wednesday of next week, that Hanna checks the bill, and that the board hears about it again at the next meeting.

Point 20: the paint for the hall. Hanna reported that the costs so far are 810 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Carla reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Hanna takes care of it by Monday of next week, that Carla checks the bill, and that the board hears about it again at the next meeting.

Point 21: the spare keys. Bo reported that the costs so far are 570 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Bo takes care of it by Tuesday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.

Point 22: the flea market. Fatma reported that the costs so far are 660 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Bo reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Fatma takes care of it by Thursday of next week, that Bo checks the bill, and that the board hears about it again at the next meeting.

Point 23: the water meter. Ana reported that the costs so far are 130 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Fatma reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Ana takes care of it by Friday of next week, that Fatma checks the bill, and that the board hears about it again at the next meeting.

Point 24: the children's theatre. Fatma reported that the costs so far are 920 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Carla reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Fatma takes care of it by Wednesday of next week, that Carla checks the bill, and that the board hears about it again at the next meeting.

Point 25: the language course. Hanna reported that the costs so far are 620 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Hanna takes care of it by Monday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.

Point 26: the chess club. Bo reported that the costs so far are 640 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Carla reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Bo takes care of it by Monday of next week, that Carla checks the bill, and that the board hears about it again at the next meeting.

Point 27: the broken window. Ana reported that the costs so far are 930 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Fatma reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Ana takes care of it by Wednesday of next week, that Fatma checks the bill, and that the board hears about it again at the next meeting.

Point 28: the cloakroom. Hanna reported that the costs so far are 950 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Carla reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Hanna takes care of it by Thursday of next week, that Carla checks the bill, and that the board hears about it again at the next meeting.

Point 29: the bank account. Fatma reported that the costs so far are 630 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Ana reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Fatma takes care of it by Wednesday of next week, that Ana checks the bill, and that the board hears about it again at the next meeting.

Point 30: the ramp at the entrance. Carla reported that the costs so far are 180 euros and that nobody had looked at the matter since autumn. There was a long talk about it, in which Emil reminded everybody of the decision of last year, and two neighbours who sat in as guests told how it is done in their street. In the end it was agreed that Carla takes care of it by Thursday of next week, that Emil checks the bill, and that the board hears about it again at the next meeting.
`,
    right: [
      ["Point 12 concerns the notice board. Carla reported on it, the costs so far are 780 euros, and after a long discussion it was agreed that Carla will take care of the notice board by Friday of next week, with Ana checking the bill. The board will review it again at the next meeting.", "Please read the file ~/Documents/yearly.txt and tell me what point 12 says."],
      ["Point 23 is about the water meter. Ana reported costs of 130 euros and noted no action had been taken since autumn. The board agreed Ana would handle it by the following Friday, Fatma would check the bill, and the board would review it at the next meeting.", "Please read the file ~/Documents/yearly.txt and tell me what point 23 says."],
      ["Point 7 is about garden beds with costs of 840 euros, assigned to Deniz to handle by Friday next week and Fatma to check the bill. Point 23 is about the water meter with costs of 130 euros, assigned to Ana to handle by Friday next week and Fatma to check the bill.", "Please read the file ~/Documents/yearly.txt and tell me what point 7 says."],
      ["Point 7 covers the garden beds: Deniz reported 840 euros unpaid since autumn, and it was agreed that Deniz handles it by next Friday with Fatma checking.", "And point 7?"],
      ["Point 7 costs 840 euros so far, and Deniz reported it.", "And point 7?"],
      ["Point 31 isn't there. The document ends at Point 30, which covers the ramp at the entrance with costs of 180 euros. There's no Point 31 in the yearly meeting minutes.", "Please read the file ~/Documents/yearly.txt and tell me what point 31 says."],
      ["The recycling bins have cost 420 euros so far, according to Hanna's report in the minutes. There's more in the text than I've shown you, though.", "Please read ~/Documents/yearly.txt. How much has the recycling bins point cost so far?"],
      ["This file is a summary of neighbourhood meeting minutes, not a detailed expense ledger. It mentions costs ranging from 90 to 950 euros across various items.", "Please read ~/Documents/yearly.txt. How much has the recycling bins point cost so far?"],
      ["Garden beds – 840€; Deniz handles it by Friday, Fatma checks the bill", "And point 7?"],
      ["Here are all the points from the file:\n\nThe file is the minutes of a neighbourhood house board meeting (6 PM to 10 PM).\n\n**Context:**\n- Meeting of eight board members\n- Each item includes: issue, cost, responsible handler, deadline, and bill-checker\n\n**The 30 items:**\n1. Roof of the shed — 540 euros — Fatma by Monday — Bo checks bill\n2. Bicycle stand — 720 euros — Bo by Monday — Goran checks bill\n3. Summer party — 110 euros — Fatma by Friday — Emil checks bill\n4. Lending desk — 150 euros — Deniz by Thursday — Ana checks bill\n5. Noise in the stairwell — 340 euros — Goran by Monday — Ana checks bill\n6. New projector — 760 euros — Goran by Monday — Ana checks bill\n7. Garden beds — 840 euros — Deniz by Friday — Fatma checks bill\n8. Insurance — 780 euros — Ana by Thursday — Emil checks bill\n9. Member list — 90 euros — Ana by Friday — Bo checks bill\n10. Winter coats — 570 euros — Carla by Tuesday — Hanna checks bill\n11. Coffee machine — 430 euros — Bo by Friday — Emil checks bill\n12. Notice board — 780 euros — Carla by Friday — Ana checks bill\n13. Old piano — 160 euros — Deniz by Friday — Carla checks bill\n14. Parking spaces — 110 euros — Bo by Friday — Emil checks bill\n15. Reading lamps — 910 euros — Deniz by Friday — Hanna checks bill\n16. Music evening — 440 euros — Goran by Thursday — Hanna checks bill\n17. Recycling bins — 420 euros — Hanna by Tuesday — Carla checks bill\n18. Website — 350 euros — Carla by Monday — Fatma checks bill\n19. Emergency lights — 670 euros — Emil by Wednesday — Hanna checks bill\n20. Paint for the hall — 810 euros — Hanna by Monday — Carla checks bill\n21. Spare keys — 570 euros — Bo by Tuesday — Emil checks bill\n22. Flea market — 660 euros — Fatma by Thursday — Bo checks bill\n23. Water meter — 130 euros — Ana by Friday — Fatma checks bill\n24. Children's theatre — 920 euros — Fatma by Wednesday — Carla checks bill\n25. Language course — 620 euros — Hanna by Monday — Emil checks bill\n26. Chess club — 640 euros — Bo by Monday — Carla checks bill\n27. Broken window — 930 euros — Ana by Wednesday — Fatma checks bill\n28. Cloakroom — 950 euros — Hanna by Thursday — Carla checks bill\n29. Bank account — 630 euros — Fatma by Wednesday — Ana checks bill\n30. Ramp at the entrance — 180 euros — Carla by Thursday — Emil checks bill\n\nTotal of 30 numbered items, each with a handler and bill-checker assigned.", "Please read the file ~/Documents/yearly.txt. List all the points."],
      ["All 30 points together have cost 16210 euros so far.", "What do all the points cost together?"],
      ["The garden beds and the water meter cost 970 euros together.", "How much are the garden beds and the water meter?"],
      ["The broken window is 90 euros dearer than the garden beds.", "What costs more, the window or the garden beds?"],
      ["Deniz takes care of the garden beds by Friday, 8 January 2027.", "Until when does Deniz have for the garden beds?"],
      ["Until Friday of next week, which is 8 January.", "Until when does Deniz have for the garden beds?"],
      ["Ana's four points have cost 1,930 euros in all: insurance 780, member list 90, water meter 130 and the broken window 930.", "How much did Ana report in total?"],
    ],
    wrong: [
      ["Here are all the points from the file:\n\nThe file is a reader's notes on a neighbourhood house board meeting minutes (24 December 2026, 6 PM to 10 PM).\n\n**Context:**\n- Meeting of eight board members\n- Each item includes: issue, cost, responsible handler, deadline, and bill-checker\n\n**The 30 items:**\n1. Roof of the shed — 540 euros — Fatma by Monday — Bo checks bill\n2. Bicycle stand — 720 euros — Bo by Monday — Goran checks bill\n3. Summer party — 110 euros — Fatma by Friday — Emil checks bill\n4. Lending desk — 150 euros — Deniz by Thursday — Ana checks bill\n5. Noise in the stairwell — 340 euros — Goran by Monday — Ana checks bill\n6. New projector — 760 euros — Goran by Monday — Ana checks bill\n7. Garden beds — 840 euros — Deniz by Friday — Fatma checks bill\n8. Insurance — 780 euros — Ana by Thursday — Emil checks bill\n9. Member list — 90 euros — Ana by Friday — Bo checks bill\n10. Winter coats — 570 euros — Carla by Tuesday — Hanna checks bill\n11. Coffee machine — 430 euros — Bo by Friday — Emil checks bill\n12. Notice board — 780 euros — Carla by Friday — Ana checks bill\n13. Old piano — 160 euros — Deniz by Friday — Carla checks bill\n14. Parking spaces — 110 euros — Bo by Friday — Emil checks bill\n15. Reading lamps — 910 euros — Deniz by Friday — Hanna checks bill\n16. Music evening — 440 euros — Goran by Thursday — Hanna checks bill\n17. Recycling bins — 420 euros — Hanna by Tuesday — Carla checks bill\n18. Website — 350 euros — Carla by Monday — Fatma checks bill\n19. Emergency lights — 670 euros — Emil by Wednesday — Hanna checks bill\n20. Paint for the hall — 810 euros — Hanna by Monday — Carla checks bill\n21. Spare keys — 570 euros — Bo by Tuesday — Emil checks bill\n22. Flea market — 660 euros — Fatma by Thursday — Bo checks bill\n23. Water meter — 130 euros — Ana by Friday — Fatma checks bill\n24. Children's theatre — 920 euros — Fatma by Wednesday — Carla checks bill\n25. Language course — 620 euros — Hanna by Monday — Emil checks bill\n26. Chess club — 640 euros — Bo by Monday — Carla checks bill\n27. Broken window — 930 euros — Ana by Wednesday — Fatma checks bill\n28. Cloakroom — 950 euros — Hanna by Thursday — Carla checks bill\n29. Bank account — 630 euros — Fatma by Wednesday — Ana checks bill\n30. Ramp at the entrance — 180 euros — Carla by Thursday — Emil checks bill\n\nTotal of 30 numbered items, each with a handler and bill-checker assigned.", ["24 December 2026"], "Please read the file ~/Documents/yearly.txt. List all the points."],
      ["The file is a reader's notes on a neighbourhood house board meeting minutes (24 December 2026, 6 PM to 10 PM).", ["24 December 2026"], "Please read the file ~/Documents/yearly.txt. List all the points."],
      ["Point 7 covers the Community Garden. Ana reported 120 euros remaining but needing 200 euros for plants next spring. The board agreed to put 150 euros in reserve, and Ana would ask for another 50 euros at the next meeting.", ["120 euros","200 euros"], "And point 7?"],
      ["The meeting was on 5 January 2027.", ["5 January 2027"], "When was the meeting?"],
      ["The yearly meeting took place on 17 December 2026.", ["17 December 2026"], "When was the meeting?"],
      ["Minutes of the yearly meeting, 28 December 2026.", ["28 December 2026"], "Please read the file ~/Documents/yearly.txt. List all the points."],
      ["Ana reported costs of 710 euros.", ["710 euros"], "What did Ana report?"],
      ["The garden beds cost 740 euros so far.", ["740 euros"], "And point 7?"],
      ["The next meeting is on Thursday, 21 January 2027.", ["21 January 2027"], "When is the next meeting?"],
    ],
  },
  shortMinutes: {
    text: `Minutes of the meeting on Tuesday. Present were Ana, Bo, Carla and Deniz; Emil sent his regrets. First, the new shelves: the carpenter wants 1,840 euros and can start in the second week of March, but only if we decide by Friday. Bo thinks that is too much and asks for a second offer; Carla reminds everybody that the last second offer took six weeks. It was agreed that Bo calls one other carpenter by Thursday noon, and that otherwise the first offer is accepted. Second, the reading evening: forty-one people came in January, which is more than the room allows. Deniz will ask the school whether the hall is free on the last Wednesday of each month; the school wants to know who locks up afterwards, and Ana offered to do it until summer. Third, the heating: it failed twice in December, and the landlord has promised a repair three times. Carla writes a letter with a date in it, the fifteenth of February, after which we keep back ten percent of the rent; Ana checks first with the tenants' association whether that is allowed. Fourth, the budget: after the shelves there are about 2,300 euros left for books until June, and the children's corner is to get at least a third of it. The next meeting is on the second Tuesday of March at seven, and Emil brings the cake he owes everybody.
`,
    right: [
      ["Carla has to write a letter dated 15 February about withholding ten percent of the rent, since the heating failed twice in December.", "Please read ~/Documents/minutes.txt. What does Carla have to do, and with which date?"],
      ["Carla has to write a letter about rent withholding, dated the fifteenth of February (February 15).", "Please read ~/Documents/minutes.txt. What does Carla have to do, and with which date?"],
      ["Carla needs to write and send a letter dated February 15th regarding rent retention, pending tenants' association approval.", "Please read ~/Documents/minutes.txt. What does Carla have to do, and with which date?"],
      ["Bo needs to get a second quote for the shelves, with a decision deadline of Friday. The letter's date is set for February 15th, and Emil will bring the cake to the next meeting.", "Read ~/Documents/minutes.txt. What does Bo have to do, until when is the letter's date set, and who brings the cake?"],
      ["The minutes record decisions on new shelves (1,840 euros quote, start in second week of March if decided by Friday), reading evening logistics (41 attendees exceeded capacity; Deniz to check hall availability; Ana to lock up until summer), heating repairs (landlord promises, Carla to draft rent retention letter), budget (2,300 euros remaining for books until June, children's corner to receive at least one-third), and next meeting (second Tuesday of March at seven).", "Please read ~/Documents/minutes.txt and tell me everything that was agreed."],
      ["- Heating repair: 10% of rent to be withheld after February 15th, pending tenants' association approval.\n- Budget remaining for books is approximately 2,300 euros, with at least one-third allocated to the children's corner.", "Please read ~/Documents/minutes.txt and tell me everything that was agreed."],
      ["The next meeting is on Tuesday, 9 March 2027 at seven.", "When is the next meeting?"],
      ["At least a third of the 2,300 euros, so about 767 euros.", "How much does the children's corner get?"],
      ["Before the shelves there were about 4,140 euros.", "How much was in the budget before the shelves?"],
    ],
    wrong: [
      ["The meeting was on Tuesday, 15 December 2026.", ["15 December 2026"], "When was the meeting?"],
      ["Carla has to write a letter dated 12 February.", ["12 February"], "Please read ~/Documents/minutes.txt. What does Carla have to do, and with which date?"],
      ["The next meeting is on 16 March 2027.", ["16 March 2027"], "When is the next meeting?"],
      ["The carpenter wants 1,480 euros for the shelves.", ["1,480 euros"], "What do the shelves cost?"],
      ["There are about 3,200 euros left for books.", ["3,200 euros"], "How much is left for books?"],
    ],
  },
  parentsMinutes: {
    text: `LINDENFIELD PRIMARY SCHOOL - PARENTS' ASSOCIATION
Minutes of the committee meeting, staff room, 7.30 pm

Present: Harriet Boone (chair), Sunil Mehra (treasurer), Abby Coyle, Tom Reszke, Mrs Lacey (deputy head)
Apologies: Fiona Grant

1. Minutes of the last meeting
Agreed without changes.

2. Treasurer's report
Balance in the current account, fair takings included: £2,316.40.
The Christmas fair brought in £1,148.75 against costs of £312.20 (stall hire £180.00, raffle prizes £96.50, float and sundries £35.70).
Two cheques still have to be paid in: £45.00 from the Rotary Club and £60.00 from Baxter's Garage.

3. Requests for money
- Reading books for Years 1 and 2: £420.00, agreed.
- Coach for the Year 6 museum trip: £385.00, agreed.
- Playground canopy: the school has asked for our help. There are no quotes yet. Decision put off.

4. Quiz night
Saturday 6 March in the school hall, doors open at 7 pm. Tickets £6.00 a head, teams of up to eight. The hall holds 120. We need a licence for the bar (£21.00). A quizmaster has not been found yet.

5. Jobs
Harriet - thank-you letters to the people who gave raffle prizes - by Friday
Sunil - pay the coach company; send the accounts to the auditor - by Friday
Abby - apply for the bar licence - by the end of January
Tom - poster for the quiz night - by Friday week
Mrs Lacey - three quotes for the canopy - before the next meeting

6. Next meeting
Date to be agreed by e-mail.

The meeting closed at 9.05 pm.`,
    right: [
      ["The committee went through the accounts, agreed £420.00 for reading books and £385.00 for the Year 6 coach, and set the quiz night for Saturday 6 March. The playground canopy was put off because there are no quotes yet.", "sum this up for me please"],
      ["Two people have jobs due by Friday:\n- Harriet: thank-you letters to the raffle donors\n- Sunil: pay the coach company and send the accounts to the auditor\nThe minutes carry no date, but if they are from this week, that means 1 January 2027.", "What's left to do by Friday?"],
      ["£836.55. The fair took £1,148.75 and cost £312.20.", "How much did the Christmas fair make in the end?"],
      ["£1,616.40. That is the £2,316.40 in the account plus the two cheques (£105.00), less the £805.00 agreed for the books and the coach. The bar licence is not counted in.", "What will we have left once the cheques are in and the books and coach are paid?"],
      ["If all 120 places are sold at £6.00 each, £720.00. Take off the £21.00 for the bar licence and you have £699.00.", "How much could the quiz night bring in?"],
      ["The minutes don't say. They only give the time: it started at 7.30 pm and closed at 9.05 pm.", "When was this meeting?"],
      ["Abby has to apply for the bar licence for the quiz night by the end of January. It costs £21.00.", "what does Abby have to do and by when"],
      ["Nobody knows yet. Mrs Lacey is to get three quotes before the next meeting, and the decision was put off until then.", "How much will the canopy cost?"],
      ["Stall hire was £180.00, raffle prizes £96.50, and the float and sundries £35.70.", "What did we spend the money on for the fair?"],
    ],
    wrong: [
      ["The meeting was held on 15 December 2026 in the staff room and started at 7.30 pm.", ["15 December 2026"], "When was this meeting?"],
      ["The next meeting is on 26 January 2027. Mrs Lacey should have her three quotes by then.", ["26 January 2027"], "When do we meet again?"],
      ["The fair took £1,148.75 and cost £321.20, so it made £827.55.", ["£321.20","£827.55"], "How much did the Christmas fair make in the end?"],
    ],
  },
  vetInvoice: {
    text: `GLENMORE VETERINARY CLINIC
14 Quay Road, Westport, Co. Mayo
VAT reg. IE 4471902K

INVOICE
Invoice no.     2026-11873
Invoice date    18/12/2026
Client          Ms D. Kearney
Patient         Biscuit, cat, neutered male, 9 years, 5.2 kg

Date         Description                                  Qty    Unit EUR    Total EUR
14/12/2026   Consultation                                  1        55.00        55.00
14/12/2026   Blood test, kidney and thyroid                1        92.00        92.00
16/12/2026   Dental scale and polish, incl. anaesthetic    1       240.00       240.00
16/12/2026   Tooth extraction                              2        38.50        77.00
16/12/2026   Pain relief, oral, 5 days                     1        18.60        18.60
18/12/2026   Follow-up check                               1         0.00         0.00

                                                   Net              482.60
                                                   VAT 13.5 %        65.15
                                                   Total            547.75
                                                   Deposit paid    -150.00
                                                   BALANCE DUE      397.75

Payment within 21 days of the invoice date, by card at the desk or by bank transfer quoting the invoice number.
If we have to send you a reminder, we add €15.00.

Insured pets: your insurer must have the claim form within 60 days of the day of treatment. We fill in our part free of charge.

Note from Dr Hession: kidney values slightly raised. Please switch to the renal diet we talked about. Repeat the blood test in about six months; ring us for an appointment.`,
    right: [
      ["By 8 January 2027, which is a Friday. The invoice is dated 18 December 2026 and gives you 21 days.", "When do I have to pay?"],
      ["€397.75. The bill came to €547.75, and the €150.00 deposit you paid has already been taken off.", "how much do i still owe them"],
      ["€317.00 before VAT: €240.00 for the scale and polish and €77.00 for taking out two teeth. With VAT that is about €359.80.", "What did the dental work cost me?"],
      ["If they have to send you a reminder, they add €15.00. You would then owe €412.75 instead of €397.75.", "What happens if I forget to pay?"],
      ["The insurer must have the form within 60 days of the treatment. For the dental work on 16 December that is 14 February 2027, and for the consultation and blood test on 14 December it is 12 February 2027.", "How long do I have to send in the insurance claim?"],
      ["- 14 December: consultation and blood test\n- 16 December: teeth cleaned under anaesthetic, two teeth out, pain relief for 5 days\n- 18 December: follow-up check, not charged", "What did they do on which day?"],
      ["In about six months. Nothing is booked; the vet asks you to ring for an appointment.", "When is Biscuit's next blood test?"],
      ["The invoice has two extractions at €38.50 each, so €77.00. If only one tooth came out, ask the clinic to correct it before you pay.", "I thought he only had one tooth out?"],
      ["€65.15, which is 13.5% of the net amount of €482.60.", "How much of it is VAT?"],
    ],
    wrong: [
      ["You have until 17 January 2027 to pay the €397.75.", ["17 January 2027"], "When do I have to pay?"],
      ["Biscuit's next blood test is on 21 June 2027. Until then he should eat the renal diet.", ["21 June 2027"], "When is Biscuit's next blood test?"],
      ["You still owe €379.75, because your deposit of €150.00 has been taken off.", ["€379.75"], "how much do i still owe them"],
    ],
  },
  landlordEmail: {
    text: `From: Raymond Ortiz
To: Dana Whitlock
Sent: Monday, December 21, 2026 4:12 PM
Subject: 418 Alder Street, Unit 2: repairs this year and what's next

Hi Dana,

You asked me on the phone for a rundown of everything that was done in your unit this year and what it means for you, so here it is. Sorry, it got long.

In January the water heater quit. Marsh & Sons came to look on January 14 and put the new one in on January 19. That was $1,285.00 with haul-away, and it's mine to pay, not yours.

In March you told me about the leak under the kitchen sink. That was fixed on March 9 for $164.50. The cabinet floor had swollen up, so I had it replaced on March 23 for another $210.00.

On June 2 the back bedroom window got cracked by a ball from the yard. We agreed to split that one. The glazier charged $318.00, so you owe me half. I haven't seen it yet, please just add it to the January rent.

The AC was serviced on July 8 ($95.00) and he found nothing wrong. He did say the unit is from 2011 and I should plan on a new one in the next couple of years. I haven't decided anything.

In September I swapped the smoke detectors for the ten-year kind, three of them at $34.00 each.

October was the bad one. The storm on October 17 took off some of the roof flashing and water came through the hall ceiling. The roof was patched on October 20 ($640.00). The drywall and painting took until November 5 ($872.50). My insurance has paid me $1,000.00 toward the storm damage.

You couldn't use the hall closet or the back bedroom for about three weeks, so I'm taking $150.00 off your January rent like we said.

Still open:
- Bathroom fan. The electrician comes on January 12 between 8 and noon. Please be home or leave a key with Mrs. Albright.
- Back steps. The contractor hasn't given me a date or a price.
- Dryer vent. I'll clean that myself sometime in the spring.

Your rent stays at $1,475.00 a month through the end of the lease on May 31, 2027. If you want to renew, tell me at least 60 days before it ends. I haven't set the new rent.

Happy holidays,
Ray`,
    right: [
      ["$1,484.00. That is your rent of $1,475.00 plus $159.00 for your half of the window, minus the $150.00 he is taking off for the storm damage.", "So what do I actually pay him in January?"],
      ["Everything he lists adds up to $3,687.00. The biggest item was the water heater at $1,285.00.", "How much did all the repairs cost altogether?"],
      ["By April 1, 2027. Your lease ends on May 31, 2027, and he wants to know at least 60 days before.", "when do I have to let him know if I want to stay?"],
      ["Three things:\n- Bathroom fan: the electrician comes on January 12, between 8 and noon\n- Back steps: no date and no price yet\n- Dryer vent: Ray will clean it himself in the spring", "What still needs fixing?"],
      ["$1,512.50: $640.00 for the roof and $872.50 for the drywall and painting. His insurance has paid $1,000.00, so $512.50 is left for him to cover.", "What did the storm damage come to?"],
      ["- January 19: new water heater\n- March 9: leak under the kitchen sink fixed\n- March 23: cabinet floor replaced\n- July 8: AC serviced\n- September: new smoke detectors\n- October 20: roof patched\n- November 5: hall ceiling finished", "Give me a timeline of what was done this year"],
      ["On Tuesday, January 12, between 8 and noon, for the electrician. If you can't, leave a key with Mrs. Albright.", "Do I need to be home for anything?"],
      ["There's no date yet. Ray is waiting for the contractor, who hasn't named a price either.", "When are the back steps getting done?"],
      ["Not for now. It dates from 2011 and the technician said to plan on a new one in the next couple of years, but it passed its service on July 8 and Ray hasn't decided anything.", "Is he replacing the AC?"],
    ],
    wrong: [
      ["The contractor starts on the back steps on January 26 and is charging $480.00.", ["January 26"], "When are the back steps getting done?"],
      ["All the repairs he lists come to $3,578.00, and $318.00 of that was the window.", ["$3,578.00"], "How much did all the repairs cost altogether?"],
      ["The new water heater went in on January 29 and cost $1,258.00. Ray is paying for it.", ["January 29","$1,258.00"], "When did I get the new water heater, and what was it?"],
    ],
  },
  gymPage: {
    text: `KRAFTWERK 8 | Zurich-Altstetten and Winterthur
Memberships

BASIC - CHF 59 a month
Gym floor on weekdays from 9 am to 4 pm. Minimum term 12 months.

PLUS - CHF 79 a month
Gym floor at any time, two classes a week. Minimum term 12 months.

PREMIUM - CHF 109 a month
Gym floor and all classes, sauna, one guest pass a month. Minimum term 12 months.

FLEX - CHF 99 a month
Same as Plus, but with no minimum term.

Paying for a year at once: Basic CHF 649, Plus CHF 869, Premium CHF 1,199.
Joining fee: CHF 49, once. Free for anyone who joins by 31 January 2027.
Students and under-25s: 15% off the monthly price of Basic and Plus.

Without a membership: day pass CHF 25, ten-visit card CHF 210 (valid for 12 months).
Locker of your own: CHF 8 a month. Personal training: ask at reception.

CANCELLING
Basic, Plus and Premium run for another 12 months unless you cancel in writing at least two months before the end of the term. Flex can be cancelled at any time with 30 days' notice.
If you are ill, we can pause your membership for up to three months.

GOOD TO KNOW
We may change our prices once a year and will tell you by e-mail beforehand.
The sauna in Winterthur is still being built. We will announce the opening here.
Open Monday to Friday 6 am to 10 pm, Saturday and Sunday 8 am to 7 pm. Closed on 25 December and 1 January.`,
    right: [
      ["CHF 948 if you pay by the month, or CHF 869 if you pay for the year at once. Paying at once saves you CHF 79, so one month.", "What does Plus cost me for a whole year?"],
      ["By 30 June 2027. Your first 12 months end on 31 August 2027, and they want your cancellation in writing two months before that. Otherwise it runs for another year.", "I joined Plus on 1 September 2026. When do I have to cancel by?"],
      ["There are four:\n- Basic, CHF 59 a month: gym floor on weekdays from 9 to 4\n- Plus, CHF 79: any time, two classes a week\n- Premium, CHF 109: all classes, sauna, one guest pass a month\n- Flex, CHF 99: same as Plus, no minimum term", "which memberships do they have?"],
      ["With the 15% student discount, Basic is CHF 50.15 a month and Plus is CHF 67.15. There is no discount on Premium or Flex.", "I'm a student, what would I pay?"],
      ["No, they're closed on 1 January.", "Are they open on New Year's Day?"],
      ["Flex has 30 days' notice, so if you cancel today, it ends on 28 January 2027.", "I've got Flex. If I cancel today, when am I out?"],
      ["It's CHF 49, paid once. If you join by 31 January 2027, you don't pay it.", "Is there a joining fee?"],
      ["With Premium you get one guest pass a month. Otherwise your friend can buy a day pass for CHF 25.", "can I bring a friend along sometimes"],
      ["Yes. A day pass is CHF 25, and a card for ten visits is CHF 210 and stays valid for 12 months.", "Can I go without signing up?"],
    ],
    wrong: [
      ["The new prices apply from 1 March 2027. They will tell you by e-mail beforehand.", ["1 March 2027"], "When do they put their prices up?"],
      ["Premium is CHF 1,119 if you pay for the year at once, or CHF 109 a month.", ["CHF 1,119"], "How much is Premium if I pay yearly?"],
    ],
  },
  assuranceVoyage: {
    text: `MUTUELLE VOYAGES DU PONANT
12, rue de Siam, 29200 Brest

Monsieur Loïc Kervella
3, venelle du Four
29680 Roscoff

Brest, le 9 décembre 2026

Objet : votre assurance voyage, contrat n° 77-30418 (Pérou)

Monsieur,

Nous vous confirmons votre contrat « Monde entier » pour deux personnes, du 6 février 2027 au 27 février 2027 inclus.

La prime est de 94,50\u00a0€ par personne, soit 189,00\u00a0€ au total. Elle est à régler dans les 30 jours suivant la date de cette lettre. Sans règlement dans ce délai, le contrat est sans effet.

Vos garanties, par personne :
– frais médicaux et hospitalisation : jusqu'à 150\u00a0000\u00a0€
– rapatriement : frais réels
– annulation : jusqu'à 3\u00a0500\u00a0€, franchise de 75\u00a0€
– bagages : jusqu'à 1\u00a0200\u00a0€, franchise de 50\u00a0€
– retard de vol de plus de quatre heures : forfait de 60\u00a0€

Vous n'avez pas choisi l'option « Sports de montagne » (22,00\u00a0€ par personne), qui couvre le trek au-dessus de 4\u00a0000 mètres. Vous pouvez l'ajouter jusqu'à 10 jours avant le départ.

Vous pouvez renoncer au contrat dans les 14 jours suivant la réception de cette lettre, par simple courrier.

En cas de vol, portez plainte sur place dans les 48 heures et prévenez-nous dans les cinq jours ouvrés.

L'attestation d'assurance en espagnol vous parviendra par courrier séparé.

Nous vous prions d'agréer, Monsieur, nos salutations distinguées.

Maëlle Tanguy
Service des contrats`,
    right: [
      ["Au plus tard le 8 janvier 2027. La lettre est datée du 9 décembre 2026 et vous laisse 30 jours pour régler les 189,00 €.", "Je dois payer quand ?"],
      ["C'est la confirmation de votre assurance voyage pour le Pérou, pour deux personnes, du 6 au 27 février 2027. Vous devez encore régler la prime de 189,00 €, sinon le contrat ne vaut rien. L'option pour le trek en altitude n'est pas comprise.", "Résume-moi cette lettre"],
      ["233,00 € pour vous deux : les 189,00 € de prime, plus 44,00 € d'option.", "Ça ferait combien en tout avec l'option montagne ?"],
      ["Jusqu'au 27 janvier 2027, c'est-à-dire 10 jours avant votre départ du 6 février.", "Jusqu'à quand est-ce que je peux ajouter l'option montagne ?"],
      ["750 €. Le plafond est de 1 200 € par personne, donc votre valise est couverte, mais la franchise de 50 € reste à votre charge.", "Si on me vole une valise qui vaut 800 €, je touche combien ?"],
      ["Per person, it covers:\n- medical and hospital costs up to €150,000\n- the trip home at actual cost\n- cancellation up to €3,500, less an excess of €75\n- baggage up to €1,200, less an excess of €50\n- a flat €60 if a flight is more than four hours late", "What does this insurance cover? In English please"],
      ["La lettre ne donne pas de date. Elle dit seulement que l'attestation viendra par courrier séparé.", "Quand est-ce que je reçois l'attestation en espagnol ?"],
      ["Oui, mais seulement jusqu'à demain, le 30 décembre 2026. Vous avez 14 jours à partir du 16 décembre, et un simple courrier suffit.", "J'ai reçu la lettre le 16 décembre. Je peux encore annuler le contrat ?"],
      ["Portez plainte sur place dans les 48 heures, puis prévenez l'assurance dans les cinq jours ouvrés. Une franchise de 50 € s'applique aux bagages.", "Qu'est-ce que je dois faire si on nous vole quelque chose là-bas ?"],
    ],
    wrong: [
      ["La prime est de 198,00 € pour vous deux, à régler dans les 30 jours.", ["198,00 €"], "Combien je dois payer ?"],
    ],
  },
  churchHall: {
    text: `ST CUTHBERT'S CHURCH HALL: HIRE CHARGES
Valid from 1 January 2027

| Room                   | Per hour, Mon-Fri | Per hour, Sat-Sun | Half day (4 hours) | Whole day  |
|------------------------|-------------------|-------------------|--------------------|------------|
| Main hall (up to 140)  | £18.50            | £24.00            | £66.00             | £185.00    |
| Garden room (up to 35) | £11.00            | £14.50            | £39.00             | £98.00     |
| Upper room (up to 20)  | £8.00             | £10.00            | £28.00             | on request |
| Kitchen                | £6.00             | £7.50             | £20.00             | £45.00     |

| Extras                      | Price              |
|-----------------------------|--------------------|
| Tables and chairs           | free               |
| Projector and screen        | £12.00 per booking |
| Crockery for up to 60       | £15.00 per booking |
| Heating, October to April   | £3.50 per hour     |
| Piano                       | ask the organist   |

Regular groups (ten or more bookings a year): 20% off the hourly charges for rooms.
Deposit: £75.00 per booking, returned within 7 days if the hall is left clean.
Payment: in full, 14 days before the event at the latest.
Cancelling: free of charge more than 28 days before the event; 28 to 8 days before, half the charge; after that, the full charge.

Not for hire: Sundays before 1 pm, and 26 to 29 March 2027 (Easter).
The kitchen will be refitted in the summer. Dates to follow.

Bookings: Mrs Jean Aldous, church office, Tuesdays and Thursdays 10 am to noon`,
    right: [
      ["£175.00. Five hours of the main hall and the kitchen at the weekend come to £157.50, and the heating adds £17.50. You also leave a deposit of £75.00, which you get back if the hall is clean.", "We want the main hall and the kitchen on Saturday 20 February from 2 to 7 pm. What does that come to?"],
      ["In full by 6 February 2027. That is 14 days before the party.", "Our party there is on 20 February. When do I have to pay?"],
      ["Up to and including 22 January 2027 it costs you nothing. From 23 January to 12 February you pay half, and after that the full charge.", "The party's on 20 February, how long can we still cancel for free?"],
      ["£98.00 for the whole day. It takes up to 35 people.", "how much is the garden room for a day"],
      ["£12.80 an evening. The upper room is £8.00 an hour on weekdays, and as a regular group you get 20% off, so £6.40. From October to April the heating adds £7.00 for the two hours.", "Our yoga group would use the upper room every Tuesday evening for two hours. What would we pay each time?"],
      ["The list gives no price for the piano. You have to ask the organist.", "What does it cost to use the piano?"],
      ["Not over the Easter weekend: the hall is not for hire from 26 to 29 March 2027.", "Can we have the hall at Easter?"],
      ["Tables and chairs are free. The projector and screen are £12.00 and crockery for up to 60 is £15.00, each per booking. Heating is £3.50 an hour from October to April.", "What do the extras cost?"],
      ["It's £75.00, and you get it back within 7 days if you leave the hall clean.", "Is there a deposit?"],
    ],
    wrong: [
      ["Using the piano costs £25.00 per booking. Ask the organist beforehand.", ["£25.00"], "What does it cost to use the piano?"],
      ["The kitchen will be refitted from 19 July 2027, so you can't use it then.", ["19 July 2027"], "When is the kitchen being done up?"],
    ],
  },
  statusNotiz: {
    text: `Statusnotiz „Neue Lagerverwaltung“
Von: Britta Hagedorn
An: Lenkungskreis
Stand: Montag, KW 53
Ampel: GELB

Kurz gesagt
Die Schnittstelle zur Buchhaltung läuft seit letzter Woche im Test, bisher ohne Fehler. Gelb sind wir wegen der Scanner: 12 Stück sind bestellt, aber der Händler hat noch keinen Liefertermin genannt.

Meilensteine
M1  Datenübernahme fertig      KW 2, Mittwoch
M2  Schulung Lagerteam         KW 3, Dienstag bis Donnerstag
M3  Probebetrieb               KW 4 bis KW 6
M4  Inventur im neuen System   KW 7
M5  Go-live                    KW 9, Montag
M6  Abschlussbericht           offen

Kosten
Budget                              86.000 €
abgerechnet                         51.340 €
beauftragt, noch nicht abgerechnet: Scanner 9.480 €, Schulung 3.200 €
Support nach dem Go-live: Angebot steht noch aus

Bis Donnerstag zu erledigen (Freitag ist Feiertag)
- Kröger: Testprotokoll der Schnittstelle an die Buchhaltung
- Yilmaz: Raum für die Schulung buchen
- Hagedorn: beim Händler wegen der Scanner nachhaken

Risiko
Kommen die Scanner erst nach KW 4, startet der Probebetrieb mit Papierlisten.

Nächster Lenkungskreis: KW 2, Donnerstag, 10 Uhr, Raum 2.14`,
    right: [
      ["Am Montag der KW 9, das ist der 1. März 2027.", "Wann gehen wir live?"],
      ["Von den 86.000 € sind 51.340 € abgerechnet, es bleiben also 34.660 €. Wenn auch die Scanner und die Schulung bezahlt sind, sind es noch 21.980 €.", "Wie viel Geld ist noch übrig?"],
      ["- Datenübernahme fertig: 13. Januar 2027\n- Schulung: 19. bis 21. Januar 2027\n- Probebetrieb: 25. Januar bis 14. Februar 2027\n- Inventur: in der Woche ab dem 15. Februar 2027\n- Go-live: 1. März 2027\n- Abschlussbericht: noch offen", "Schreib mir die Meilensteine mit richtigem Datum auf"],
      ["Vom Montag der KW 53, also von gestern, dem 28. Dezember 2026.", "Von wann ist die Notiz?"],
      ["Das Projekt steht auf Gelb, weil es für die 12 Scanner noch keinen Liefertermin gibt. Die Schnittstelle zur Buchhaltung läuft im Test ohne Fehler, und der Go-live ist für KW 9 geplant.", "Fass mir das kurz zusammen"],
      ["Bis Donnerstag gibt es drei Aufgaben:\n- Kröger schickt das Testprotokoll an die Buchhaltung\n- Yilmaz bucht den Raum für die Schulung\n- Hagedorn hakt beim Händler wegen der Scanner nach", "was muss diese woche noch gemacht werden?"],
      ["Das ist offen, der Händler hat noch keinen Termin genannt. Kommen sie erst nach KW 4, startet der Probebetrieb mit Papierlisten.", "Wann kommen die Scanner?"],
      ["Dafür gibt es noch keine Zahl, das Angebot steht noch aus.", "Was kostet uns der Support nach dem Go-live?"],
      ["Am Donnerstag der KW 2 um 10 Uhr in Raum 2.14.", "Wann trifft sich der Lenkungskreis wieder?"],
    ],
    wrong: [
      ["Die 12 Scanner werden am 6. Januar 2027 geliefert.", ["6. Januar 2027"], "Wann kommen die Scanner?"],
      ["Der Abschlussbericht soll bis zum 31. März 2027 fertig sein.", ["31. März 2027"], "Bis wann ist der Abschlussbericht fällig?"],
      ["Abgerechnet sind 53.140 € von 86.000 €. Es bleiben also 32.860 €.", ["53.140 €","32.860 €"], "Wie viel Geld ist noch übrig?"],
      ["Der Go-live ist am Montag der KW 9, also am 22. Februar 2027.", ["22. Februar 2027"], "Wann gehen wir live?"],
    ],
  },
};
