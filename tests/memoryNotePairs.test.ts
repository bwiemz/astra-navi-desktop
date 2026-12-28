import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { comparePeople, type NoteSubject, subjectOf } from "../src/core/memory/noteSubject.ts";
import { type NoteSuccession, noteSuccession } from "../src/core/memory/noteSuccession.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { isHistoricalMemoryQuery, Recall } from "../src/core/recall.ts";

/**
 * Everyday sentences for the three decisions about older notes, in both directions:
 * which note a correction sets aside, which note a later one overtakes, and which question
 * brings overtaken notes back. A rule that is changed has to hold for all of them.
 */
const rows = (table: string): string[][] =>
  table
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.split(" | "));

/** The older note | his message | the note she saves: the older note is set aside. */
const CORRECTED = rows(`
  Captain has yoga on Monday | I also have yoga on Thursday, not on Monday | Captain has yoga on Thursday
  Captain likes coffee | Actually I also hate coffee | Captain hates coffee
  Captain's sister Anna is a nurse | Actually Anna is a midwife | Anna is a midwife
  Mia is 7 | Actually my daughter Mia is 8 | Captain's daughter Mia is 8
  Captain drinks coffee every morning | I quit coffee. | Captain quit coffee
  Captain's daughter Mia is 7 | Actually Mia is 8 now | Mia is 8
  Captain has lunch with Leo on Monday | Actually I have breakfast with Leo on Monday | Captain has breakfast with Leo on Monday
  Captain's band The Foxes is a trio | Actually The Foxes is a quartet | The Foxes is a quartet
  Captain flies to Paris on Monday | Actually I take the train to Paris on Monday | Captain takes the train to Paris on Monday
  Jo is Captain's landlord | Actually Jo isn't my landlord, Kim is. | Kim is Captain's landlord, not Jo
  Captain's Sonos speaker is in the bathroom | Actually the Sonos speaker is in the bedroom | Captain's Sonos speaker is in the bedroom
  Captain has two BMWs | Actually I have only one BMW | Captain has only one BMW
  Captain's flight to Tokyo is on 3 May | Actually my flight to Tokyo is on 5 May, not 3 May | Captain's flight to Tokyo is on 5 May
  Captain's friend Jo lives in Paris | Actually Jo lives in Lyon, not Paris | Jo lives in Lyon
  Captain's ThinkPad is a T14 | Actually the ThinkPad is an X1, not a T14 | Captain's ThinkPad is an X1
  Captain speaks Portuguese | Actually I speak Spanish, not Portuguese | Captain speaks Spanish
  Jo and Kim are siblings | Actually Jo and Kim are cousins | Jo and Kim are cousins
  Captain likes metal music | I don't like metal music, only jazz. | Captain does not like metal music, only jazz
  Captain is allergic to MSG | I'm not allergic to MSG | Captain is not allergic to MSG
  Rex is a Beagle | Actually Rex isn't the Beagle, Max is | Max is a Beagle
  キャプテンの妹はアンナ | 妹はアンナじゃなくてミナだよ | キャプテンの妹はミナ
  Captain's boss is on holiday | Actually Kim is on holiday, not my boss | Kim is on holiday
  Captain's doctor is on the third floor | Actually my dentist is on the third floor, not my doctor | Captain's dentist is on the third floor
  The neighbour's cat is called Tiger | Actually the neighbour's dog is called Tiger, not the cat | The neighbour's dog is called Tiger
  Captain's sister lives in Bern | Actually my brother lives in Bern, not my sister | Captain's brother, not his sister, lives in Bern
  Captain has two Sonys | Actually I have four Sonys, not just two | Captain has four Sonys
  Captain bought a Kia | No, I bought a Hyundai, not a Kia | Captain bought a Hyundai
  Captain takes his pills at 8 | I don't take my pills at 8, I take them at 9. | Captain does not take his pills at 8, he takes them at 9
  The Tesla belongs to Captain's wife | Actually the Tesla belongs to my brother | The Tesla belongs to Captain's brother
  Captain wants the AC at 21 | Actually I want the AC at 22, not 21 | Captain wants the AC at 22
  Captain's fridge temperature is 5 degrees | Fix that: the fridge is at 4 degrees | Captain's fridge temperature is 4 degrees
  Captain's friend Tom works at Acme | Actually it's Jo who works at Acme, not Tom | Captain's friend Jo works at Acme
  Captain plays the guitar | Actually I play the bass, not the guitar | Captain plays the bass
  Captain collects stamps | Actually my uncle collects stamps, I don't | Captain's uncle collects stamps
  Captain's PS5 is the digital edition | Actually it's the disc edition | Captain's PS5 is the disc edition
  Captain trusts Jo | I also don't trust Jo | Captain does not trust Jo
  Rex eats Royal Canin | Actually Rex eats Purina now, not Royal Canin | Rex eats Purina
  Captain's friend Tom moved to Graz | Actually my friend Paul moved to Graz, not Tom. He also got married | Captain's friend Paul moved to Graz
  Captain speaks French | I don't speak French. | Captain does not speak French
  Captain's team meeting is on Monday | Actually the team meeting is on Tuesday. Can you also remind me an hour before? | Captain's team meeting is on Tuesday
  Captain's boss is Kim | My manager isn't Kim. | Captain's manager is not Kim
  Captain's Xbox is in the bedroom | Actually the Xbox is in the living room, not the bedroom | Captain's Xbox is in the living room
  Captain has 20 TB on his NAS | Actually I have 40 TB on my NAS | Captain has 40 TB on his NAS
  Captain has an old Nokia | Actually it's a new Nokia | Captain has a new Nokia
  Captain has several Macs | Actually I have just two Macs | Captain has two Macs
  Captain's sister is allergic to nuts | Actually it's my brother who is allergic to nuts, not my sister | Captain's brother is allergic to nuts
  Captain's mother has the spare key | Actually the neighbour has the spare key, not my mother | The neighbour has Captain's spare key
  Captain watches the news | Actually I also never watch the news | Captain never watches the news
  Captain's Kindle is a Paperwhite | It's an Oasis, not a Paperwhite, my Kindle | Captain's Kindle is an Oasis
  Jo studies in Delft | Actually Jo doesn't study in Delft, Kim does | Kim studies in Delft
  Captain's PIN hint is the zoo | Actually my PIN hint is the pool | Captain's PIN hint is the pool
  Captain's sister is named Mia | Actually her name is Mira, not Mia. | Captain's sister is named Mira
  Captain's BMW is in the garage | The BMW was moved to the workshop | Captain's BMW is in the workshop
  Captain's CPU is a Ryzen 7 5800X | No, it's a Ryzen 9 5900X, not a Ryzen 7 | Captain's CPU is a Ryzen 9 5900X
  Captain's neighbour has the spare key | Actually my brother has the spare key, not the neighbour | Captain's brother has the spare key
  Captain loves Paris | Actually I also hate Paris | Captain hates Paris
  Captain's flatmate is from Chile | No, my colleague is from Chile, not my flatmate | Captain's colleague is from Chile
  Captain's trainer is vegan | Actually my trainer isn't vegan, my barber is | Captain's barber is vegan
  Captain's Nintendo Switch is broken | Actually the Nintendo Switch works fine, it was only the dock | Captain's Nintendo Switch works fine
  Captain eats meat | Actually I don't eat meat or fish | Captain does not eat meat or fish
  Captain eats meat | I also don't eat meat anymore | Captain does not eat meat anymore
  Captain's boss is Kim | Kim is not my boss. | Kim is not Captain's boss
  Captain's landlord is Mr. Holm | My landlady is Ms. Berg, not Mr. Holm | Captain's landlady is Ms. Berg
  Captain's flight is at 9:40 | Actually my flight is at 10:15 | Captain's flight is at 10:15
  Captain is 41 | Actually I'm 42 | Captain is 42
  Captain's kids are 4 and 6 | Actually my kids are 5 and 7 | Captain's kids are 5 and 7
  Captain has an A4 | Actually I have an A6 | Captain has an A6
  Captain's physio is on Monday and Thursday | Actually the physio is on Tuesday and Friday | Captain's physio is on Tuesday and Friday
  Anna is Captain's sister | Anna is my cousin, not my sister. | Anna is Captain's cousin
  Captain is a member of the ADAC | Actually I'm not a member of the ADAC | Captain is not a member of the ADAC
  Captain's rent is 900 EUR | No, the rent is 950 EUR | Captain's rent is 950 EUR
  Captain's MRI is on Tuesday | Morning! The MRI isn't on Tuesday, it's on Thursday | Captain's MRI is on Thursday
  Captain's birthday is in May | My birthday isn't in May, it's in June | Captain's birthday is in June
  Captain's car is a BMW X3 | Actually my car is an Audi Q5, not a BMW X3 | Captain's car is an Audi Q5
  Captain likes his job | Actually I don't like my job | Captain does not like his job
  Captain's sister lives in Bern | I mixed that up, my brother lives in Bern, not my sister | Captain's brother lives in Bern
  Captain is Austrian | Actually I'm Swiss, not Austrian | Captain is Swiss
  Captain has ADHD | Actually I don't have ADHD | Captain does not have ADHD
  Captain likes jazz | Actually I don't like jazz anymore | Captain does not like jazz
  Captain's dog is called Rex | The dog isn't called Rex, he's called Max | Captain's dog is called Max
  Captain likes jazz | No, I don't like jazz | Captain doesn't like jazz
  The PR is ready | Actually the PR is not ready | The PR is not ready
  Captain's exam is on Monday | The exam is on Tuesday, not Monday | Captain's exam is on Tuesday
  Ruth owes Captain 20 EUR | Omar owes me 20 EUR, not Ruth | Omar owes Captain 20 EUR
  Captain has a PhD | Actually I don't have a PhD, I have an MSc | Captain has an MSc
  Captain's sister lives in Oslo | My sister doesn't live in Oslo, she lives in Bergen | Captain's sister lives in Bergen
  Captain is single | Actually I'm also not single | Captain is not single
  Captain has two BMWs | I have three BMWs, not two | Captain has three BMWs
  Captain follows the NBA | Actually I don't follow the NBA | Captain does not follow the NBA
  Kim lives in Bern | Actually Kim doesn't live in Bern | Kim does not live in Bern
  Captain's daughter plays the violin | Sorry, my son plays the violin, not my daughter | Captain's son plays the violin
  Captain's brother is lactose intolerant | Sorry, my sister is lactose intolerant, not my brother | Captain's sister is lactose intolerant
  Captain drives a Golf | I went from a Golf to a Zoe | Captain drives a Zoe
  Captain lives in Chennai | I shifted to Coimbatore | Captain lives in Coimbatore
  Captain arbeitet bei Bosch | Ich bin von Bosch zu Siemens gewechselt | Captain arbeitet bei Siemens
  Captain nutzt Vodafone fürs Handy | Ich bin von Vodafone zu O2 gewechselt | Captain nutzt O2
  Captain plays Zelda | Actually I also finished Zelda | Captain finished Zelda
  Captain drives a BMW | Actually I also sold the BMW | Captain sold the BMW
  Captain has no children | Our daughter was born yesterday | Captain has a daughter
  Captain has no children | My son was born last night | Captain's son was born
  Captain has no wife | Actually my wife is called Eva | Captain's wife is called Eva
  Captain's home insurance is with Allianz | I switched my home insurance from Allianz to HUK | Captain's home insurance is with HUK
  Captain's email provider is GMX | I switched my email from GMX to Proton | Captain's email provider is Proton
`);

/** The same, but the older note is still true, or he did not take it back. */
const BOTH_HOLD = rows(`
  Captain has yoga on Monday | I also have yoga on Thursday | Captain has yoga on Thursday
  Captain works at Bosch | I don't work at Bosch headquarters | Captain does not work at Bosch headquarters
  Captain skis in winter | Actually I also skate in winter | Captain skates in winter
  Captain's company is in Berlin | Actually the company party isn't in Berlin | Captain's company party is not in Berlin
  Captain works at Bosch | I'm not working at Bosch tomorrow | Captain is not working at Bosch tomorrow
  Captain likes jazz | Actually I don't like jazz festivals | Captain does not like jazz festivals
  艦長はコーヒーが好き | 妻はコーヒーが好きじゃない | 艦長の妻はコーヒーが好きじゃない
  Captain eats pork | I don't eat pork at my in-laws | Captain does not eat pork at his in-laws
  Captain works at Bosch | Actually I studied before I worked at Bosch | Captain studied before he worked at Bosch
  Captain's team meets on Monday | The other team doesn't meet on Monday | The other team does not meet on Monday
  Captain smokes | My wife asked me why I don't smoke outside | Captain does not smoke outside
  Captain's sister lives in Bern | Actually Kim's brother lives in Bern | Kim's brother lives in Bern
  Captain's cat is allergic to chicken | Actually my dog is allergic to chicken too | Captain's dog is allergic to chicken
  Captain's GPU is an RTX 4070 | Actually Jo's GPU is an RTX 4080, not 4070 | Jo's GPU is an RTX 4080
  Captain's dog is called Bella | Actually my friend's dog is called Bella as well | Captain's friend's dog is called Bella
  Captain eats meat | I also don't eat fish | Captain does not eat fish
  Captain likes Muse | Actually I like Blur as well | Captain likes Blur
  Captain's car is a Golf | My wife's car is a Polo, not a Golf | Captain's wife's car is a Polo
  Captain works with Kim | Actually I live with Kim | Captain lives with Kim
  Captain and Lena live in Bern | Actually Lena lives in Basel now, not Bern | Lena lives in Basel
  Captain's team meets in Paris | Our team doesn't meet in Rome. | Captain's team does not meet in Rome
  Captain has 16 GB of RAM | Actually my wife has 32 GB of RAM | Captain's wife has 32 GB of RAM
  Captain does not like metal chairs | I like metal music. | Captain likes metal music
  Leo has a motorbike | Actually Sam also has a motorbike | Sam has a motorbike
  Captain's sister eats fish | Actually my brother eats fish as well as my sister | Captain's brother eats fish
  Iris teaches maths | Actually Noah teaches maths as well | Noah teaches maths
  Captain likes sushi | My wife doesn't like sushi | Captain's wife does not like sushi
  Captain is allergic to nuts | Actually my wife is allergic to nuts as well, not just me | Captain's wife is allergic to nuts
  Zoe runs marathons | Actually Finn runs marathons too | Finn runs marathons
  Captain has a cat named Rex | Our neighbour's cat isn't named Rex | The neighbour's cat is not named Rex
  Captain lives in Berlin | My friend Jo moved to Berlin. | Captain's friend Jo moved to Berlin
  Captain lent Jan a drill | Jan doesn't have the drill from Uwe | Jan does not have Uwe's drill
  Captain drinks coffee in the morning | I don't drink tea in the morning | Captain does not drink tea in the morning
  Captain drinks coffee | Actually I don't drink coffee in the evening | Captain does not drink coffee in the evening
  Captain's bank is in the Netherlands | I moved to the Netherlands | Captain moved to the Netherlands
  Captain's BMW is blue | My wife's BMW isn't blue | Captain's wife's BMW is not blue
  Captain's sister and brother live in Peru | Actually my cousin lives in Peru, not my sister | Captain's cousin lives in Peru
  Mia eats meat | Actually Mia and I don't eat meat on Fridays | Captain and Mia do not eat meat on Fridays
  Captain works in Paris | Actually I live in Paris too | Captain lives in Paris
  Captain's MRI is on Tuesday | Actually my CT is also on Tuesday | Captain's CT is on Tuesday
  Captain goes to the gym in the morning | I don't go to the gym in the evening. | Captain does not go to the gym in the evening
  The printer is in the hallway | The scanner isn't in the hallway. | The scanner is not in the hallway
  Captain uses the BMW for work | I never use the BMW for holidays | Captain does not use the BMW for holidays
  Captain's wife is allergic to nuts | Actually my son isn't allergic to nuts | Captain's son is not allergic to nuts
  Captain drinks coffee | Actually my wife doesn't drink coffee | Captain's wife does not drink coffee
  Captain works at Acme | My brother Tom no longer works at Acme. | Captain's brother Tom no longer works at Acme
  Captain plays the cello | Actually my wife plays the cello, I don't play anything on Sundays | Captain's wife plays the cello
  Captain's son broke his arm | Actually my daughter broke her leg | Captain's daughter broke her leg
  Pia works nights at the clinic | Actually Lars works days at the clinic | Lars works days at the clinic
  Captain's dentist appointment is on Friday | Actually the doctor appointment is also on Friday | Captain's doctor appointment is on Friday
  Captain's landlord is Kim | Actually Kim is also my dentist | Captain's dentist is Kim
  Captain's wife drives an Opel | Actually not only my wife, my son drives an Opel too | Captain's son drives an Opel
  Captain's uncle has a boat | My cousin has a boat too, actually | Captain's cousin has a boat
  Captain's friend Jo lives in Paris | My friend Kim doesn't live in Paris anymore. | Captain's friend Kim no longer lives in Paris
  Captain's Audi is at the garage | Actually the BMW is at the garage, too | Captain's BMW is at the garage
  Captain has a BMW | Actually I have not only a BMW but an Audi | Captain has an Audi
  Captain's sister lives in Bern | Actually my brother lives in Bern, not only my sister | Captain's brother lives in Bern
  Captain's brother has a drone | I have my own drone, not my brother's drone | Captain has a drone
  Captain has yoga on Monday | On Thursday I have pilates, not yoga | Captain has pilates on Thursday
  Captain's parents live in Trier | My aunt lives in Trier, not with my parents | Captain's aunt lives in Trier
  Captain's brother has a drone | I have a drone, not my brother's | Captain has a drone
  Captain speaks French | Kai speaks French, not me alone | Kai speaks French
  Captain's son has football on Monday | On Wednesday my son has judo, not football | Captain's son has judo on Wednesday
  Captain has a cat | My neighbour has a cat and I don't mind | Captain's neighbour has a cat
  Captain takes the bus on Mondays | On Fridays I take the car, not the bus | Captain takes the car on Fridays
  The bins go out on Monday | On Thursday the paper goes out, not the bins | The paper goes out on Thursday
  Captain runs on Mondays | On Tuesdays I swim, I don't run | Captain swims on Tuesdays
  Captain's sister plays the piano | My daughter plays the piano. My sister doesn't have a piano | Captain's daughter plays the piano
  Captain's brother has a boat | I have a boat, not as big as my brother's | Captain has a boat
  Captain's kids live in Bern | Actually my son lives in Basel | Captain's son lives in Basel
  Captain runs on Mondays | Actually I swim on Fridays | Captain swims on Fridays
  Captain's boss is Kim | My landlord isn't Kim, it's Lee | Captain's landlord is Lee
  Captain's dentist is on Tuesday | I can't come on Tuesday. The dentist costs 80 euros | Captain's dentist costs 80 euros
  Captain's team uses Slack | Actually Tom doesn't use Slack | Captain's colleague Tom does not use Slack
  Captain likes jazz | Actually you don't like jazz | Captain does not like jazz
  Captain speaks French | Kai speaks French, I don't hear any accent | Kai speaks French
  Captain's NAS is in the basement | The router isn't in the basement, it's in the hall | Captain's router is in the hall
  Captain is allergic to coffee | I switched from coffee to tea | Captain drinks tea
  Captain's cat is called Chrome | I switched from Chrome to Firefox | Captain uses Firefox
  Captain's sister works at Bosch | I went from Bosch to Siemens | Captain works at Siemens
  Captain lives in Berlin | I fly from Berlin to Rome on Friday | Captain flies to Rome on Friday
  Captain plays Zelda | Actually I also finished Mario | Captain finished Mario
  Captain's sister has no children | Our daughter was born yesterday | Captain has a daughter
  Captain has no children | My sister has a daughter now | Captain's sister has a daughter
  Captain's car insurance is with Allianz | I switched my home insurance from Allianz to HUK | Captain switched his home insurance from Allianz to HUK
  The laptop runs Windows 11 | the media PC was upgraded from Windows 10 to Windows 11 | The media PC was upgraded from Windows 10 to Windows 11
  Captain uses Chrome on his phone | I went from Chrome to Firefox on my laptop | Captain uses Firefox on his laptop
  Captain nutzt Vodafone zu Hause | Ich bin mit dem Handy von Vodafone zu O2 gewechselt | Captain nutzt O2
  Captain lives in Berlin | I went from Berlin to Rome by train | Captain took the train to Rome
`);

/** The same, where he also denies something that has nothing to do with the older note. */
const SIDE_REMARKS = rows(`
  Captain's haircut is on Friday at 14:45 | Actually the haircut is on Saturday, I'm not in town on Friday | Captain's haircut is on Saturday at 14:45
  Captain's address is Seeweg 4, 24103 Kiel | Actually it's Seeweg 14, the courier couldn't find me | Captain's address is Seeweg 14, 24103 Kiel
  Choir practice is on Monday at 19:30 | Actually choir practice is on Tuesday, Mondays don't suit Ina | Choir practice is on Tuesday at 19:30
  Captain takes 20 mg of iron in the morning | Actually I take it in the evening, it doesn't upset my stomach then | Captain takes 20 mg of iron in the evening
  The movers come on 3 June at 8 | I don't know who told you that. Actually the movers come on 4 June | The movers come on 4 June at 8
  Captain rides the tram to work | Actually I cycle to work, not by car | Captain cycles to work
  Captain's sofa is grey | Actually my sofa is green, not my sister's | Captain's sofa is green
  Lunch with Ada is on Thursday | Actually lunch with Ada is on Friday, not today | Lunch with Ada is on Friday
  The spare fuse is in the hall | Actually the spare fuse is in the cellar, not in the garage | The spare fuse is in the cellar
  Captain's rent is 720 euros | Actually my rent is 760 euros, not counting the parking space | Captain's rent is 760 euros
  Captain's niece is called Elin | Actually my niece is called Elen, don't ask me why | Captain's niece is called Elen
  The recital starts at 6 | Actually the recital starts at 7, no hurry, it isn't far | The recital starts at 7
  Captain's vet is Dr. Moor | Actually my vet is Dr. Kern, Dr. Moor doesn't work there any more | Captain's vet is Dr. Kern
  Captain's printer is a Canon | Actually my printer is an Epson, it's not that old | Captain's printer is an Epson
  Captain's favourite soup is miso | Actually my favourite soup is pho, I'm not a fan of miso | Captain's favourite soup is pho
  The library card number is 88120 | Actually the library card number is 88210, I didn't read it right | The library card number is 88210
  Captain's team has nine people | Actually my team has ten people, not counting me | Captain's team has ten people
  The barbecue is on Saturday | Sorry, I wasn't awake. Actually the barbecue is on Sunday | The barbecue is on Sunday
  Captain's shoe size is 41 | Actually my shoe size is 42, please don't mix that up again | Captain's shoe size is 42
  Captain's son is 11 | Actually my son is 12, he's not a little kid any more | Captain's son is 12
  Captain does not eat fish | Actually I eat trout now | Captain eats trout
  Captain has no allergies | I'm allergic to penicillin | Captain is allergic to penicillin
  Captain has no pets | We got a cat called Miso | Captain has a cat called Miso
  Captain does not take any medicine | I take ramipril 5 mg now | Captain takes ramipril 5 mg
  Captain does not drink alcohol | I drink a glass of wine now and then again | Captain drinks a glass of wine now and then
`);

/** A denial, another day or an old "does not" is no reason to lose what is true beside it. */
const STILL_TRUE = rows(`
  Captain is allergic to walnuts | Actually my kids are allergic to milk, not me | Captain's kids are allergic to milk
  Captain's sister lives in Leeds | Actually my aunt lives in York, I don't see her often | Captain's aunt lives in York
  Captain likes tea | Actually my wife likes coffee, not decaf | Captain's wife likes coffee
  Practice on Monday is at 5 | Actually practice on Wednesday is at 6 | Practice on Wednesday is at 6
  The bus on Sunday leaves at 9:10 | Actually the bus on Saturday leaves at 8:10, not that I'd be up | The bus on Saturday leaves at 8:10
  Captain's train on 3 January is at 8:15 | Actually my train on 5 January is at 9:20 | Captain's train on 5 January is at 9:20
  The gas bill for 2024 was 1100 euros | Actually the gas bill for 2025 was 1240 euros | The gas bill for 2025 was 1240 euros
  Breakfast at the hotel is 7 to 10 on weekdays | Actually breakfast at the hotel is 8 to 11 on Sunday | Breakfast at the hotel is 8 to 11 on Sunday
  Captain does not eat pork | I eat fish on Fridays | Captain eats fish on Fridays
  Captain is not allergic to nuts | I'm allergic to cats | Captain is allergic to cats
  Captain does not eat pork | I bought a new bike | Captain has a new bike
  Captain does not like coffee | I like tea | Captain likes tea
  Captain does not like dogs | Actually I have two cats | Captain has two cats
  Captain has no siblings | I have two kids | Captain has two kids
`);

/** From one to another: her tool may ask her to save it again as a correction, and she does. */
const FROM_ONE_TO_ANOTHER = rows(`
  Captain's server is at Hetzner. | we moved the server from hetzner to ovh | Captain moved his server from Hetzner to OVH.
  Captain's bank is Sparkasse. | changed my bank from sparkasse to n26 | Captain switched his bank from Sparkasse to N26.
  Captain's bank is Sparkasse. | i changed banks, from sparkasse to n26 | Captain changed banks from Sparkasse to N26.
  Captain's insurance is with Allianz. | our insurance went from allianz to huk | Captain's insurance switched from Allianz to HUK.
  Captain's blog runs on WordPress. | we migrated the blog from wordpress to ghost | Captain migrated his blog from WordPress to Ghost.
  Captain's standup is at 9. | we moved the standup from 9 to 10 | Captain's standup moved from 9 to 10.
  Captain's photos are in Google Photos. | moved my photos from google photos to immich | Captain moved his photos from Google Photos to Immich.
`);

/** With several older notes, X marks the one that is set aside. */
const ONE_OF_SEVERAL = rows(`
  -X | Captain runs on Fridays + Captain runs on Mondays | Actually I run on Thursdays, not Mondays | Captain runs on Thursdays
  -X | Captain's flight is on 3 May + Captain's flight back is on 10 May | Actually the flight back is on 11 May, not 10 | Captain's flight back is on 11 May
  -X | Mia has ballet on Monday + Mia has ballet on Friday | Actually Mia has ballet on Thursday, not Friday | Mia has ballet on Thursday
  X-- | Captain has a cat + Captain has a sister + Captain has a boat | Actually I have a dog, not a cat | Captain has a dog
  -X | Captain likes tea + Captain likes coffee | Actually I don't like coffee | Captain does not like coffee
  X- | Captain has a BMW + Captain has a Vespa | Actually I have an Audi, not a BMW | Captain has an Audi
  X- | Captain likes jazz + Captain likes blues | Actually I don't like jazz | Captain does not like jazz
  --X | Captain has a boat + Captain has a sister + Captain has a cat | Actually I have a dog, not a cat | Captain has a dog
  X- | Captain's NAS has 8 TB + Captain's PC has 8 TB | Actually the NAS has 12 TB | Captain's NAS has 12 TB
  -X | Captain's GPU is an RTX 4070 + Captain's GPU has 12 GB VRAM | Actually the GPU has 16 GB VRAM | Captain's GPU has 16 GB VRAM
  -X | Captain is allergic to nuts + Captain's son is allergic to nuts | Actually my son is allergic to milk, not nuts | Captain's son is allergic to milk
  -X | Kai is 30 + Mia is 28 | Actually Mia is 29 | Mia is 29
  -X | Captain's flight to Rome is on 3 May + Captain's flight to Oslo is on 9 May | Actually my flight to Oslo is on 10 May, not the 9th | Captain's flight to Oslo is on 10 May
  -X- | Captain's NAS has 8 TB + Captain's NAS is in the basement + Captain's NAS is a Synology | Actually the NAS is in the attic, not the basement | Captain's NAS is in the attic
  -X | Captain works at Siemens + Captain worked at Bosch until 2015 | Actually I worked at Bosch until 2016 | Captain worked at Bosch until 2016
  X- | Captain worked at Bosch until 2015 + Captain works at Siemens | Actually I worked at Bosch until 2016 | Captain worked at Bosch until 2016
  X- | Captain's wife's Tesla is black + Captain's Tesla is white | Actually my wife's Tesla is red | Captain's wife's Tesla is red
  -X | Captain works at Siemens + Captain's wife works at Siemens | Actually my wife works at Bosch | Captain's wife works at Bosch
  X- | Captain's Tesla is white + Captain's wife's Tesla is black | Actually my Tesla is red, not white | Captain's Tesla is red
  X- | Captain's MRI is on Tuesday + Captain's dentist appointment is on Tuesday | Actually the MRI is on Thursday, not Tuesday | Captain's MRI is on Thursday
  -X | Captain has a house in the USA + Captain's conference is in Canada | Actually my conference is in the USA, not Canada | Captain's conference is in the USA
  -X | Captain is friends with Kim + Captain had lunch with Jo | Actually I had lunch with Kim, not Jo | Captain had lunch with Kim
  -X | Captain likes Berlin + Captain's office is in Potsdam | Actually my office is in Berlin, not Potsdam | Captain's office is in Berlin
  -X | Captain has a meeting on Monday + Captain has a haircut on Monday | I have a dentist appointment on Monday, not a haircut | Captain has a dentist appointment on Monday
  -X | Captain's bank is in Paris + Captain's dentist Dr. Weiss is in Rome | Actually my dentist is in Paris, not Rome | Captain's dentist is in Paris
  -X | Captain has choir on Monday + Captain has yoga on Tuesday at 6 with Ina | Actually I have yoga on Monday, not Tuesday | Captain has yoga on Monday
  --X | Captain's oven is a Bosch + Captain likes Bosch tools + Captain's dishwasher is a Miele | Actually the dishwasher is a Bosch, not a Miele | Captain's dishwasher is a Bosch
  ----X | Kim is Captain's boss + Kim likes tea + Kim is a pilot + Kim has a boat + Captain's meeting is with Jo | Actually my meeting is with Kim, not Jo | Captain's meeting is with Kim
  ---- | Captain likes olives + Captain's brother Tim lives in Hamburg + Captain's brother Tim works at Airbus + Captain's brother Tim is 40 | Actually Tim likes flying | Captain's brother Tim likes flying
  ---- | Captain is learning Italian + Captain's son Max is allergic to peanuts + Captain's son Max is 5 years old + Captain's son Max has a bike | Actually Max is learning to swim | Captain's son Max is learning to swim
  X- | Captain's sister lives in Bern + Captain's brother lives in Basel | Actually my sister lives in Basel too | Captain's sister lives in Basel
  -- | Captain's sister lives in Bern + Captain's brother lives in Bern | Actually my cousin lives in Bern too | Captain's cousin lives in Bern
`);

/** An older note | a newer one that says plainly that it is over. */
const OVERTAKEN = rows(`
  Captain lives in Oslo. | Captain moved from Oslo, Norway to Berlin, Germany.
  Captain lives in Oslo. | Captain moved to São Paulo.
  Captain lives in Oslo. | Captain is now living in Berlin with his girlfriend Mia.
  Captain's sister Anna lives in Leeds. | Anna moved to York.
  Captain lives in Oslo. | Update: Captain moved to Berlin.
  Captain lives in Oslo. | Captain relocated to Berlin for work in March 2026.
  Captain lives in Oslo. | Captain moved to Berlin. He left his job at Acme.
  I live in Oslo. | I moved to Berlin last week.
  Captain's parents live in Leeds. | Captain's mum and dad moved to York.
  User lives in Oslo. | User moved to Munich last month.
  Captain lives in Oslo. | Captain moved from Oslo to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin with Mia and lives in Kreuzberg.
  Captain lives in Oslo. | Captain moved to Berlin with his wife Mia last weekend.
  Captain and Mia live in Oslo. | Captain and Mia moved to Berlin.
  Captain lives in Oslo. | To be closer to his kids, Captain moved to Berlin.
  Captain lives in California. | Captain moved into a flat in Berlin.
  Captain lives in Oslo. | Captain is now living in Berlin.
  Mia lives in Oslo. | Captain and Mia are divorced and Mia now lives in Berlin.
  Captain lives in Oslo. | Captain moved to Berlin with his wife Mia last week.
  Captain lives in Oslo. | Captain moved to a new apartment in Berlin.
  Captain lives in Oslo. | Captain moved to Berlin (Kreuzberg).
  Captain lives in Oslo. | Captain, his wife and their son moved to Berlin.
  Anna lives in Leeds. | Anna now lives in York.
  Captain lives in Oslo. | Captain relocated to Berlin in March.
  Captain lives in Oslo. | Captain and his wife moved to Berlin.
  Captain lives in Oslo. | Captain now lives in Berlin, Germany, with his family.
  Captain lives in Oslo. | Captain moved to Berlin in May 2026.
  Captain's mother lives in Leeds. | Captain's mum moved to York.
  Captain is living in a small flat in central Oslo since 2019. | Captain moved from Oslo to Berlin in March 2026.
  Captain's sister Anna lives in Paris. | Captain's sister Anna moved to Dublin.
  Captain lives in Oslo. | Captain relocated to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin with his partner Jo and their cat last month.
  Captain lives in Oslo. | Captain moved to Berlin on 3 March 2026 for his job at Siemens.
  Captain lives in Oslo. | Mia sold the flat and Captain moved to Berlin.
  Captain's sister Anna lives in Paris. | Captain and Anna fell out, and Captain's sister Anna moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin and works at Siemens.
  Captain lives in Oslo. | Captain moved to St. Louis in May.
  Captain lives in Oslo. | Captain moved to Berlin with Mia, who works at Siemens.
  Captain lives in Oslo. | Captain moved to Berlin on 2026-03-01.
  Lena lives in Oslo. | Lena moved to Berlin.
  Captain lives in Oslo. | Captain now lives in Berlin.
  Captain lives in Oslo. | Captain moved to Berlin, Germany in February 2026.
  Captain lives in Oslo. | Captain just moved to Berlin and is settling in.
  Captain lives in Oslo. | Big news: we moved to Berlin.
  Captain's old friend Jo lives in Oslo. | Captain's old friend Jo moved to Berlin.
  Captain's main workstation runs Ubuntu 22.04. | Captain switched the main workstation from Ubuntu to Arch Linux.
  Captain's NAS runs Debian. | The NAS was migrated from Debian to TrueNAS.
  Captain's browser is Chrome. | Captain switched browsers from Chrome to Firefox.
  Captain's yoga class is on Monday. | Captain's yoga classes moved from Monday to Friday.
  Captain's gym is FitX. | Captain changed gyms from FitX to McFit in March.
  Captain's editor is VS Code. | Captain switched editors from VS Code to Zed.
  Captain drinks tea. | Captain switched from tea to coffee.
  Captain works at Acme. | Captain moved from Acme to Globex.
  Captain uses VS Code. | Captain switched from VS Code to Zed last week and loves it.
  Captain's bank is Chase. | Captain switched banks from Chase to Ally.
  Captain's bank is Chase. | Captain changed banks from Chase to Ally in March 2026.
  Captain's main workstation runs Windows 10. | Captain upgraded the main workstation from Windows 10 to Windows 11.
  Captain's team uses Slack. | Captain's team switched from Slack to Teams in March.
  Captain uses VS Code. | Captain switched from VS Code to Zed.
  Captain banks with DNB. | Captain switched banks from DNB to Nordea.
  Captain uses VS Code. | Captain switched from VS Code to Zed last week.
  Captain works at Acme. | Captain changed jobs from Acme to Globex.
  Captain uses VS Code. | Update: Captain switched from VS Code to Zed.
  Captain drives a Volvo. | Captain switched cars from a Volvo to a Tesla.
  Captain uses VS Code as his editor. | Captain switched his editor from VS Code to Zed.
  Captain uses VS Code. | Captain switched from VS Code to Zed because it is faster.
  Captain uses VS Code. | Captain got tired of it and switched from VS Code to Zed.
  Captain nutzt Vodafone. | Captain ist von Vodafone zu O2 gewechselt.
  Captain wohnt in Kiel. | Captain ist von Kiel nach Trier gezogen.
  Captain drives a Golf. | Captain went from a Golf to a Zoe.
  Captain drinks oat milk. | Captain switched from oat milk to soy milk.
  Captain lives in Norway. | Captain moved to the Netherlands.
`);

/** The newer note is about someone else, another time, a story, a plan or another thing. */
const NOT_OVERTAKEN = rows(`
  The captain lives in Berlin. | Anna moved to Rome.
  The office is based in Kiel. | Captain's sister moved to Rome.
  Captain lives in München. | Captain moved to Munich.
  Captain lives in Oslo. | The team standup moved to Friday.
  Captain lives in Oslo. | Captain moved to Berlin Mitte office.
  Captain lives in Oslo. | my brother moved to Berlin
  Captain lives in Oslo. | Captain moved to Berlin with his army.
  Captain lives in Oslo. | Maybe: Captain moved to Berlin.
  Captain lives in Oslo. | Captain wants to visit Jo. Jo moved to Berlin.
  Captain lives in Oslo. | Captain has a sister named Anna, recently moved to Berlin.
  Captain's girlfriend lives in Oslo. | Captain moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin after the war with his grandparents.
  Captain lives in Oslo. | Jo and I are old friends, he moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin (theme).
  Captain lives in Oslo. | Captain is married. His wife's family moved to Berlin.
  Captain lives in Oslo. | Captain, his wife and their son visited Tom, who moved to Berlin.
  Captain lives in Oslo. | Captain wants to have moved to Berlin by May.
  Captain lives in Oslo. | Captain grew up in Leeds, moved to Berlin and now lives in Oslo.
  Captain lives in Oslo. | Captain moved to Berlin. It didn't work out, he is back home.
  Captain's mother lives in Leeds. | Jo's mother moved to York.
  Captain lives in Oslo. | Captain's moved to Berlin time zone.
  Captain lives in Oslo. | Captain moved to Norway.
  Captain lives in Oslo. | Captain moved to Split Keyboard.
  Captain lives in Oslo. | Captain jokes that he moved to Berlin.
  The Millers live in Oslo. | Tom Miller moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin (in the game).
  Captain lives in Oslo. | Captain moved to Berlin with his first wife.
  Captain lives in Oslo. | Captain has a brother and he moved to Berlin.
  Captain lives in Oslo. | Captain: the team moved to Berlin.
  Captain's parents live in Leeds. | Anna moved to Dublin.
  Captain lives in Oslo. | Captain moved to Sweden on Mullvad VPN.
  Captain lives in Oslo. | Captain moved to Berlin. He came back in May.
  Captain lives in Oslo. | Captain helped Jo and she moved to Berlin.
  Captain lives in Oslo. | Captain might have moved to Berlin.
  Captain lives in Oslo. | His sister moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin and regrets it, he is home again.
  Captain's brother lives in Oslo. | Captain's younger brother moved to Berlin.
  Captain lives in Oslo. | The 5th moved to Berlin.
  Captain lives in Oslo. | Captain and his brother fell out and his brother moved to Berlin.
  Captain lives in Oslo. | The team captain moved to Berlin.
  Captain's girlfriend lives in Oslo. | Captain's new girlfriend moved to Berlin.
  Captain lives in Oslo. | Captain's friend Jo moved to Lisbon.
  Captain lives in Oslo. | Captain moved to Berlin on paper only.
  Captain lives in Oslo. | We moved to Berlin as the offsite location.
  Captain lives in Oslo. | Captain moved to Berlin with his family when he was six.
  Captain lives in Oslo. | Captain's parents and sister moved to Berlin.
  Captain lives in Oslo. | Jo is Captain's friend and moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin in 2012.
  Captain lives in Oslo. | Captain moved to Berlin after university.
  Captain lives in Oslo. | Captain moved to Texas Instruments.
  Captain lives in Oslo. | Captain moved to Berlin (joke).
  Captain lives in Oslo. | Captain's order was moved to Berlin.
  Captain lives in Oslo. | Captain works for Acme, recently moved to Berlin.
  Captain's brother lives in Bergen. | Captain's brother-in-law moved to Paris.
  Captain lives in Oslo. | Captain wrote a story where he moved to Berlin.
  Captain lives in Oslo. | Jo, Captain's friend, moved to Berlin.
  Captain lives in Oslo. | Captain temporarily moved to Berlin.
  Captain lives in Oslo. | Captain's Friday meeting moved to Berlin time.
  Captain lives in Oslo. | Captain regrets that he moved to Berlin.
  Captain and Lena live in Oslo. | Lena moved to Berlin.
  Captain lives in Oslo. | Captain moved to Berlin where he first learned to code.
  Captain lives in Oslo. | Captain moved to Florence's.
  Captain lives in Oslo. | Captain misses Jo since she moved to Lisbon.
  Captain lives in Oslo. | Captain moved to Brave.
  Captain uses VS Code. | Captain switched from VS Code to Zed. It didn't last.
  The billing project uses Postgres. | The shop project migrated from Postgres to SQLite.
  Captain uses VS Code. | Captain has a friend, Jo, recently switched from VS Code to Zed.
  Captain is allergic to Penicillin. | Captain's doctor switched him from Penicillin to Doxycycline.
  Captain uses VS Code. | Captain read that Jo switched from VS Code to Zed.
  Captain likes coffee with oat milk. | Captain switched the meeting from coffee to lunch.
  Captain is allergic to milk. | Captain switched from milk to oat milk in coffee.
  Captain has choir on Monday. | Captain changed classes from Monday to Friday.
  Captain uses VS Code. | Captain, whose brother switched from VS Code to Zed, is curious.
  Captain uses an iPhone. | Captain's sister Anna switched from iPhone to Pixel.
  Captain uses VS Code. | Captain switched from VS Code to Zed. He switched back.
  Captain uses VS Code. | Captain switched from VS Code to Zed at work.
  Captain prefers tea. | Captain switched the order from tea to coffee.
  Captain's dog is Rex. | Captain changed the name of the robot from Rex to Max.
  Captain lives in Oslo. | Email from Tom: I now live in Berlin.
  The yoga class is on Monday. | The dentist appointment moved from Monday to Friday.
  Captain was born in May. | Captain moved the deadline from May to June.
  Captain lives in Oslo. | WhatsApp from Mum: I moved to Berlin.
  Captain's sister works at Acme. | Captain moved from Acme to Globex.
  Captain drives a Volvo. | Captain replaced the Volvo keyring with a new one.
  Captain uses Chrome at work. | Captain switched from Chrome to Firefox.
  The laptop runs Ubuntu and the server runs Ubuntu. | Captain switched the laptop from Ubuntu to Fedora.
  Captain owns a house and a Volvo. | Captain replaced his Volvo with a Tesla.
  Captain uses Chrome. | Captain asked to have the script changed from Chrome to Firefox.
  Captain works at Acme in the finance team. | Captain changed jobs from Acme to Globex.
  Captain lives in Oslo. | Captain moved to his girlfriend's place in Berlin.
  Captain lives in Oslo. | Captain is in Berlin until Friday.
  Captain lives in Oslo. | Captain moved to chapter 4 of the London novel.
  Captain lives in Oslo. | Captain's character now lives in Berlin.
  Captain lives in Oslo. | Captain and Mia have a son, Leo, now living in Berlin.
  Captain lives in Oslo. | Captain might be moving to Berlin.
  Captain lives in Oslo. | Captain is now living in Berlin for an internship.
  Captain lives in Oslo. | Captain now lives in Berlin. He no longer likes it there.
  Captain lives in Oslo. | Captain's old laptop now lives in Berlin.
  Captain lives in Oslo. | Captain and Mia are both now living in Berlin and Paris.
  Captain lives in Oslo. | Captain now lives in Berlin on a scholarship.
  Captain lives in Oslo. | Captain now lives in Berlin during the week.
`);

/** What is written beside an older note that says more than what a newer one ends. */
const MARKED = rows(`
  change | Captain works for Deloitte in Frankfurt | Captain changed from Deloitte to KPMG
  change | Captain uses Vodafone for mobile | Captain switched from Vodafone to O2
  change | Captain's email provider is GMX | Captain switched his email from GMX to Proton
  change | Captain works at Bosch as an engineer and has a company car | Captain went from Bosch to Siemens
  change | Captain's sister works at Aldi in Bonn | Captain's sister changed from Aldi to Lidl
  change | Captain arbeitet bei Bosch in Reutlingen | Captain wechselte von Bosch zu Siemens
  home, it seems | Captain lives in Accra | Captain moved to Kumasi
  home, it seems | Captain lives in Porto Alegre | Captain moved to Florianópolis
  home, it seems | Captain lives in Chennai | Captain shifted to Coimbatore
  home, it seems | Captain lives in Erfurt | Captain moved to Weimar
  none | Captain likes coffee with oat milk | Captain switched from coffee to tea
  none | Captain is allergic to coffee | Captain switched from coffee to tea
  none | Captain owns a coffee shop | Captain switched from coffee to tea
  none | Captain holds shares in Acme | Captain moved from Acme to Globex
  none | Captain's cat is called Chrome | Captain switched from Chrome to Firefox
  none | Captain's favourite team is Liverpool | Captain moved from Liverpool to Chelsea
  none | Captain's sister works at Bosch | Captain moved from Bosch to Siemens
  none | Captain works at Bosch | Captain's sister moved from Bosch to Siemens
  none | Captain works at Bosch | Captain might change from Bosch to Siemens
  none | Captain uses Vodafone at home | Captain switched his mobile from Vodafone to O2
  none | Captain plays tennis on Monday | Captain moved from Monday to Tuesday
  none | Captain takes the train from Berlin to Rome | Captain moved from Berlin to Hamburg
  none | Captains Schwester arbeitet bei Bosch | Captain ist von Bosch zu Siemens gewechselt
  none | Captain arbeitet bei Bosch | Captain ist nie von Bosch zu Siemens gewechselt
  none | Captain works in Accra | Captain moved to Kumasi
  none | Captain lives in Accra | Captain's brother moved to Kumasi
  none | Captain lives in Accra | Captain wants to move to Kumasi
  none | Captain lives in Oslo | Captain moved to O2
  none | Captain lives in Oslo | The team moved to Slack
`);

/** Questions and requests that need what was. */
const ASKS_ABOUT_PAST = rows(`
  Which task app did I use before TickTick?
  What was my email address before the new one?
  What used to be my favourite band?
  What did the front door code use to be?
  What was the name of my first cat?
  Which email program did I use previously?
  Tell me about my time in Oslo
  all my homes so far
  Before I moved to Dubai, which city was I living in during January 2026?
  in which city was my old apartment?
  My previous address?
  Which country did I live in before?
  who was my previous boss
  What was home before Berlin?
  What was my last address?
  Which city did my parents live in before Trier?
  When was my MRI before it was moved?
  Which distro did the server have before Debian?
  Remember where I used to live?
  Where did I call home before Berlin?
  and before Oslo?
  My old place, where was it?
  Where was my flat before this one?
  whats my old address
  I lived where before Berlin?
  my old apartment, which city was it in?
  my old address?
  What country was I in before Germany?
  I need the address I had before moving
  Where was Anna living before she moved?
  Give me my address from before I moved
  I used to live somewhere cold, where was that?
  what was the main workstation's OS before
  Where was I based before?
  And where before that?
  Was my old flat in Oslo?
  What was home for me before Berlin?
  What's my old company called?
  When did I move to Dubai?
  before Berlin I lived where?
  my old flat?
  what did I call home before Berlin?
  where'd I live before?
  Where did we use to live?
  Where did Anna live before she moved?
  Was I in Oslo before?
  What was running on the main workstation before Arch?
  before dubai i lived where?
  So where was I based before Berlin?
  And the one before that?
  what was the captain's home before Berlin?
  Where did I live as a student?
  What was my old company called?
  When did I get married?
  Was I ever living in Norway?
  My old home?
  Where was our home before we came here?
  Where was I in 2022?
  Where did Anna use to live?
  wasn't my home in Oslo before?
  what was the workstation running before?
  In which city did I spend 2023?
  can you tell me which city I was living in back in 2023?
  What day was my MRI before they moved it?
  Which neighbourhood did I live in in Oslo?
  What was the name of my old company?
  When did I leave Mexico?
  What was my first address in Norway?
  old home?
  where was I before Berlin?
  In what city did I spend 2022?
  Where did my sister live before Dublin?
  did i live in oslo before?
  what's the previous OS on my workstation?
  Where did I come from before Dubai?
  Hey, what was the city I lived in before this one again?
  what phone did I have before this one?
  How did I get to work before I had the car?
  where am I from originally
  old city?
  What was my city before this one?
  Where did I grow up?
  Did I use to live in Oslo?
  How long have I lived in Berlin?
  my last address please
  Where'd we live back then?
  what's my ex address
  How many cities have I lived in?
  in what cities have I lived
  Where had I been living?
  all cities I have lived in
  Where did we live when Mia was born?
  Where were we living when Leo was born?
  Since when have I been in Berlin?
  Did my sister Anna live in Paris?
  Who was my last boss?
  All the places I've lived
  List every place I've lived
  Have I ever lived abroad?
  Wasn't Oslo my home town?
  Where have we lived together?
  where else have I lived?
  Was Oslo my home?
  Who was my landlord back then?
  my ex landlord's name?
  what's my last city?
  Have I lived anywhere besides Berlin?
  Have I lived in Oslo?
`);

/** Messages that only hold a word like "before" or "old", or ask about now. */
const NOT_ABOUT_PAST = rows(`
  previous track
  Where did I save the file?
  Open the previous tab
  How old is my sister?
  Was I supposed to call someone?
  Did I miss any calls?
  Show command history
  reply to my earlier mail
  Show the previous email from Anna
  How old am I?
  did I already send my address to Anna?
  Clear my browsing history before I go
  Recycle my old computer
  what time is it before you go
  Did I lock the door?
  What's on my calendar before noon?
  Show me my browser history
  Sell my old car
  Who was at the door before?
  Rename the old folder to archive and open it
  What was my last question?
  What was my train number?
  Did the parcel come before noon?
  What is the history of Berlin?
  my old phone is broken, where can I sell it?
  Which restaurants are near where I live, I want to eat before the film?
  提交之前先跑测试
  What was my screen time last week?
  Before lunch, clear my desk
  Delete old screenshots from my desktop
  move my old files to the archive
  Did I get any mail today?
  Run the tests before you commit the change please
  食べる前に手を洗うべき？
  What did we discuss before lunch?
  Before Friday, what do I have to finish?
  Show me the old logs
  Convert my old photos to webp
  コミットする前にテストを走らせて
  What was on my calendar yesterday?
  What did I write in the last email?
  The one before that was better
  Which is the earlier train?
  Clean up the old branches and push
  The previous release had a bug, fix it
  What was the last thing you said?
  Was the build green before the merge?
  Restore the previous version of the file
  Can we do it earlier?
  以前のコミットを取り消して
  Did you water the plants before you left?
  Who broke the build before me?
  Is the old version still running?
  Show my previous message
  What's in the old folder?
  undo my last change
  When did the war end?
  How is my time in June planned?
  Was my mail sent?
  Did my backup finish?
  Who wrote Faust?
  Is this my home folder?
  Did my package arrive?
  Where do I live and what is the weather there?
  Did my mail go out?
  Was the test green?
  How many times have I moved this file?
  Send it to the address I gave you
  Is the NAS still running?
  Did we win?
  Which song was that?
  What's my address?
  When is my MRI?
  What did Tom say yesterday?
  What time is my MRI?
`);

const noModel: Embedder = { embed: () => Promise.reject(new Error("no model")) };

/** Saves `text` after he said `said`, and tells what `read` finds in the store then. */
async function afterSaving<T>(
  older: readonly string[],
  said: string,
  text: string,
  read: (memory: MemoryStore, olderIds: readonly string[]) => T,
  followsHint = false,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "astra-note-pairs-"));
  try {
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const ids: string[] = [];
    for (const old of older) {
      const saved = await memory.save({
        kind: "fact",
        text: old,
        source: "explicit",
        provenanceClass: "owner_direct",
      });
      ids.push(saved.memory.id);
    }
    let steps = 0;
    const host = {
      memory,
      recall: new Recall(memory, noModel),
      policy: () => ({ workspace: dir, readOutsideText: false }),
      ownerWords: () => [said],
      turnOwnerText: () => said,
      turnEvidenceText: () => said,
      currentOwnerMessage: () => said,
      step: () => (steps += 1),
      ask: () => Promise.resolve({ approved: true as const }),
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      log: () => undefined,
    } as unknown as ToolHost;
    const remember = createTools(host)[TOOLS.remember]?.handler as (
      input: unknown,
    ) => Promise<string>;
    const answer = await remember({ kind: "fact", text });
    const replaces = /call remember again with .*replaces: "(\w+)"/.exec(answer)?.[1];
    if (followsHint && replaces !== undefined) await remember({ kind: "fact", text, replaces });
    return read(memory, ids);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** Marks each older note that was set aside with an X. */
const setAside = (older: readonly string[], said: string, text: string): Promise<string> =>
  afterSaving(older, said, text, (memory, ids) =>
    ids.map((id) => (memory.get(id)?.validUntil ? "X" : "-")).join(""),
  );

describe("remember, when he corrects something", () => {
  it.each(CORRECTED)("sets aside: %s <- %s", async (older = "", said = "", text = "") => {
    expect(await setAside([older], said, text)).toBe("X");
  });

  it.each(SIDE_REMARKS)("sets aside: %s <- %s", async (older = "", said = "", text = "") => {
    expect(await setAside([older], said, text)).toBe("X");
  });

  it.each([...BOTH_HOLD, ...STILL_TRUE])(
    "keeps: %s <- %s",
    async (older = "", said = "", text = "") => {
      expect(await setAside([older], said, text)).toBe("-");
    },
  );

  it.each(FROM_ONE_TO_ANOTHER)("shows only the newer when she follows the hint: %s <- %s", async (older = "", said = "", text = "") => {
    const shown = await afterSaving([older], said, text, (memory) => memory.snapshot(), true);
    expect(shown).toContain(text);
    expect(shown).not.toContain(older);
  });

  it("takes her wording of a change he told for his, and a guess of hers for a guess", async () => {
    const older = "Captain's email provider is GMX";
    const shownAfter = (said: string, text: string): Promise<string> =>
      afterSaving([older], said, text, (memory) => memory.snapshot());
    const told = await shownAfter(
      "I switched from GMX to Proton",
      "Captain switched his email from GMX to Proton",
    );
    expect(told).toContain("Captain switched his email from GMX to Proton");
    expect(told).not.toContain(older);
    // Of his mail he said nothing here, so what is not his stays marked, and does not go.
    const aside = await shownAfter("I switched from GMX to Proton", "Captain moved his calendar from GMX to Proton");
    expect(aside).toContain(older);
    // He did not say that GMX is over: her guess waits for him and is not shown.
    const guessed = await shownAfter(
      "Actually Proton looks nice",
      "Captain's email provider changed to Proton",
    );
    expect(guessed).toContain(`${older} [`);
    expect(guessed).not.toContain("Proton");
  });

  it.each(ONE_OF_SEVERAL)("%s: %s <- %s", async (marks = "", older = "", said = "", text = "") => {
    expect(await setAside(older.split(" + "), said, text)).toBe(marks);
  });
});

function successionOf(older: string, newer: string, isOneShown = false): NoteSuccession {
  const note = (id: string, text: string, at: string): Memory => ({
    id,
    kind: "fact",
    text,
    points: [],
    tags: [],
    createdAt: at,
    updatedAt: at,
    hits: 0,
  });
  const notes = [
    note("older", older, "2025-11-01T00:00:00.000Z"),
    note("newer", newer, "2026-03-05T00:00:00.000Z"),
  ];
  const order = new Map(notes.map(({ id }, index) => [id, index]));
  return noteSuccession(isOneShown ? notes.slice(0, 1) : notes, notes, order, "Captain");
}
const isOvertaken = (older: string, newer: string): boolean =>
  successionOf(older, newer).replacedBy.has("older");

describe("a newer note beside an older one", () => {
  it.each(OVERTAKEN)("hides: %s <- %s", (older = "", newer = "") => {
    expect(isOvertaken(older, newer)).toBe(true);
  });

  it.each(NOT_OVERTAKEN)("keeps: %s <- %s", (older = "", newer = "") => {
    expect(isOvertaken(older, newer)).toBe(false);
  });

  it.each(MARKED)("marks (%s): %s <- %s", (mark = "", older = "", newer = "") => {
    const { replacedBy, ages } = successionOf(older, newer);
    expect(replacedBy.has("older")).toBe(false);
    expect(ages.get("older")?.outdated ?? "none").toBe(mark);
  });

  it("finds the same when the older note is the only one shown", () => {
    const pairs = [...OVERTAKEN, ...NOT_OVERTAKEN, ...MARKED.map(([, ...pair]) => pair)];
    for (const [older = "", newer = ""] of pairs) {
      const [all, one] = [false, true].map((isOneShown) => successionOf(older, newer, isOneShown));
      expect(one?.replacedBy.get("older"), `${older} <- ${newer}`).toBe(
        all?.replacedBy.get("older"),
      );
      expect(one?.ages.get("older"), `${older} <- ${newer}`).toEqual(all?.ages.get("older"));
    }
  });

  it("does not call the home of one outdated because another one moved", () => {
    const outdated = (older: string, newer: string): string | undefined =>
      successionOf(older, newer).ages.get("older")?.outdated;
    expect(outdated("The office is based in Kiel.", "Anna moved to Rome.")).toBeUndefined();
    expect(outdated("Captain is based in Kiel.", "Captain moved to Rome.")).toBe("home");
  });
});

describe("a question about someone's past", () => {
  it.each(ASKS_ABOUT_PAST)("is one: %s", (query = "") => {
    expect(isHistoricalMemoryQuery(query)).toBe(true);
  });

  it.each(NOT_ABOUT_PAST)("is none: %s", (query = "") => {
    expect(isHistoricalMemoryQuery(query)).toBe(false);
  });

  it("reads a long message, unbroken or not, in no more time than its length asks for", () => {
    for (const part of ["é", "a ", "my old ", "did anna ", "what was the my "]) {
      const before = process.cpuUsage();
      isHistoricalMemoryQuery(part.repeat(50_000 / part.length));
      const { user, system } = process.cpuUsage(before);
      // Fifty thousand letters in one run took seconds; now this is a matter of milliseconds.
      expect((user + system) / 1000, part).toBeLessThan(1500);
    }
    expect(isHistoricalMemoryQuery(`${"x".repeat(5000)} where did I live before?`)).toBe(true);
  });
});

describe("whom a note opens with", () => {
  const read = (text: string): NoteSubject => subjectOf(text, ["marten"]);

  it.each([
    ["Captain lives in Oslo", "Marten moved to Berlin", "same"],
    ["Captain's mum is a vet", "Captain's mother is a nurse", "same"],
    ["Captain's sister Anna is a vet", "Anna is a nurse", "same"],
    ["Captain lives in Oslo", "Captain's best friend Jo moved", "different"],
    ["Captain's brother is a vet", "Captain's brother's wife is a vet", "different"],
    ["Captain's sister Anna is a vet", "Captain's sister Mia is a vet", "different"],
    ["Captain's mother is a vet", "Captain's mum and dad moved", "part"],
    ["Captain's cousin is a vet", "Captain's cousin is a nurse", "unsure"],
    ["Captain's kid is a vet", "Captain's son is a nurse", "unsure"],
  ])("%s / %s: %s", (one, other, sameness) => {
    const [a, b] = [read(one).people[0], read(other).people[0]];
    if (!a || !b) throw new Error("names nobody");
    expect(comparePeople(a, b)).toBe(sameness);
  });

  it("tells a thing of his from himself, and a list from one of two", () => {
    expect(read("Captain's car is red")).toMatchObject({ thing: "car", people: [{ him: true }] });
    expect(read("Captain has a car").thing).toBe("");
    expect(read("Captain and Mia live in Oslo").people).toHaveLength(2);
    expect(read("Captain and Mia's son moved").people).toHaveLength(1);
    expect(read("The standup moved to Friday").people).toEqual([]);
  });
});
