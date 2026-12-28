/**
 * Names of countries, regions and larger cities, so "moved to Berlin" can be told from "moved
 * to Slack". The list only has to be right, not complete: "moved to" a name that is not here is
 * read as a move all the same, but marks the older home as outdated instead of leaving it out
 * (see `noteSuccession.ts`).
 *
 * Left out on purpose, because in a note they as often mean something else: Phoenix, Java,
 * Mobile, Orange, Derby, Victoria, and the macOS names (Monterey, Ventura, Sonoma, Sequoia,
 * Tahoe, Catalina, Sierra, Yosemite).
 */

const REGIONS =
  "Afghanistan|Albania|Algeria|Andorra|Angola|Argentina|Armenia|Australia|Austria|Azerbaijan|" +
  "Bahamas|Bahrain|Bangladesh|Barbados|Belarus|Belgium|Belize|Benin|Bhutan|Bolivia|Bosnia|" +
  "Bosnia and Herzegovina|Botswana|Brazil|Brunei|Bulgaria|Burkina Faso|Burundi|Cambodia|Cameroon|" +
  "Canada|Cape Verde|Chad|Chile|China|Colombia|Congo|Costa Rica|Croatia|Cuba|Cyprus|Czechia|" +
  "Czech Republic|Denmark|Djibouti|Dominican Republic|Ecuador|Egypt|El Salvador|England|Eritrea|" +
  "Estonia|Eswatini|Ethiopia|Faroe Islands|Fiji|Finland|France|Gabon|Gambia|Georgia|Germany|Ghana|" +
  "Greece|Greenland|Guatemala|Guinea|Guyana|Haiti|Holland|Honduras|Hong Kong|Hungary|Iceland|India|" +
  "Indonesia|Iran|Iraq|Ireland|Israel|Italy|Ivory Coast|Jamaica|Japan|Jordan|Kazakhstan|Kenya|" +
  "Kosovo|Kuwait|Kyrgyzstan|Laos|Latvia|Lebanon|Lesotho|Liberia|Libya|Liechtenstein|Lithuania|" +
  "Luxembourg|Macau|Madagascar|Malawi|Malaysia|Maldives|Mali|Malta|Mauritania|Mauritius|Mexico|" +
  "Moldova|Monaco|Mongolia|Montenegro|Morocco|Mozambique|Myanmar|Namibia|Nepal|Netherlands|" +
  "New Zealand|Nicaragua|Niger|Nigeria|North Korea|North Macedonia|Northern Ireland|Norway|Oman|" +
  "Pakistan|Palestine|Panama|Papua New Guinea|Paraguay|Peru|Philippines|Poland|Portugal|Puerto Rico|" +
  "Qatar|Romania|Russia|Rwanda|Samoa|San Marino|Saudi Arabia|Scotland|Senegal|Serbia|Seychelles|" +
  "Sierra Leone|Singapore|Slovakia|Slovenia|Somalia|South Africa|South Korea|South Sudan|Spain|" +
  "Sri Lanka|Sudan|Suriname|Sweden|Switzerland|Syria|Taiwan|Tajikistan|Tanzania|Thailand|Togo|" +
  "Trinidad|Tunisia|Turkey|Turkmenistan|UAE|UK|US|USA|Uganda|Ukraine|United Arab Emirates|" +
  "United Kingdom|United States|Uruguay|Uzbekistan|Venezuela|Vietnam|Wales|Yemen|Zambia|Zimbabwe|" +
  "Alabama|Alaska|Alberta|Andalusia|Arizona|Arkansas|Bavaria|British Columbia|Brittany|California|" +
  "Catalonia|Colorado|Connecticut|Cornwall|Delaware|Devon|Flanders|Florida|Hawaii|Idaho|Illinois|" +
  "Indiana|Iowa|Kansas|Kent|Kentucky|Louisiana|Maine|Manitoba|Maryland|Massachusetts|Michigan|" +
  "Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Brunswick|New Hampshire|New Jersey|" +
  "New Mexico|New South Wales|Newfoundland|Normandy|North Carolina|North Dakota|Nova Scotia|Ohio|" +
  "Oklahoma|Ontario|Oregon|Pennsylvania|Provence|Quebec|Queensland|Rhode Island|Sardinia|" +
  "Saskatchewan|Saxony|Sicily|South Carolina|South Dakota|Tasmania|Tennessee|Texas|Tuscany|Tyrol|" +
  "Utah|Vermont|Virginia|Washington State|West Virginia|Wisconsin|Wyoming|Yorkshire";

const CITIES =
  "Aachen|Aalborg|Aarhus|Aberdeen|Abidjan|Abu Dhabi|Abuja|Accra|Adelaide|Addis Ababa|Albany|" +
  "Albuquerque|Alexandria|Algiers|Alicante|Almaty|Amman|Amsterdam|Anchorage|Ankara|Ann Arbor|" +
  "Antalya|Antwerp|Asheville|Asuncion|Athens|Atlanta|Auckland|Augsburg|Austin|Baghdad|Baku|Bali|" +
  "Baltimore|Bangalore|Bangkok|Barcelona|Bari|Basel|Bath|Beijing|Beirut|Belfast|Belgrade|Bengaluru|" +
  "Bergen|Berkeley|Berlin|Bern|Bilbao|Birmingham|Bochum|Bogota|Boise|Bologna|Bonn|Bordeaux|Boston|" +
  "Boulder|Bournemouth|Bradford|Brasilia|Bratislava|Braunschweig|Bremen|Brest|Brighton|Brisbane|" +
  "Bristol|Brno|Brooklyn|Bruges|Brussels|Bucharest|Budapest|Buenos Aires|Buffalo|Busan|Cairo|" +
  "Calgary|Cambridge|Canberra|Cancun|Cape Town|Caracas|Cardiff|Casablanca|Charleston|Charlotte|" +
  "Chengdu|Chennai|Chiang Mai|Chicago|Chisinau|Christchurch|Cincinnati|Cleveland|Cluj|Cluj-Napoca|" +
  "Coimbra|Cologne|Colombo|Colorado Springs|Columbus|Copenhagen|Cordoba|Cork|Coventry|Curitiba|" +
  "Dakar|Dallas|Damascus|Dar es Salaam|Darmstadt|Delft|Delhi|Denver|Detroit|Dhaka|Dijon|Doha|" +
  "Dortmund|Dresden|Dubai|Dublin|Dubrovnik|Duisburg|Dundee|Dunedin|Durban|Dusseldorf|Edinburgh|" +
  "Edmonton|Eindhoven|El Paso|Erfurt|Essen|Exeter|Faro|Florence|Fort Worth|Frankfurt|Freiburg|" +
  "Fremont|Fukuoka|Galway|Gdansk|Gdynia|Geneva|Genoa|Ghent|Glasgow|Goa|Gothenburg|Gottingen|" +
  "Granada|Graz|Grenoble|Groningen|Guadalajara|Guangzhou|Haarlem|Haifa|Halifax|Hamburg|Hamilton|" +
  "Hanoi|Hanover|Harare|Hartford|Havana|Heidelberg|Helsinki|Hiroshima|Ho Chi Minh City|Hobart|" +
  "Honolulu|Houston|Hull|Hyderabad|Indianapolis|Innsbruck|Inverness|Irvine|Islamabad|Istanbul|" +
  "Izmir|Jacksonville|Jaipur|Jakarta|Jeddah|Jena|Jersey City|Jerusalem|Johannesburg|Kabul|Kampala|" +
  "Kansas City|Kaohsiung|Karachi|Karlsruhe|Kassel|Kathmandu|Katowice|Kaunas|Kharkiv|Kiel|Kigali|" +
  "Kingston|Kinshasa|Klagenfurt|Kobe|Kolkata|Konstanz|Krakow|Kristiansand|Kuala Lumpur|Kuwait City|" +
  "Kyiv|Kiev|Kyoto|La Paz|Lagos|Lahore|Las Vegas|Lausanne|Leeds|Leicester|Leiden|Leipzig|Leuven|" +
  "Liege|Lille|Lima|Limerick|Linkoping|Linz|Lisbon|Liverpool|Ljubljana|Lodz|London|Long Beach|" +
  "Los Angeles|Louisville|Luanda|Lubeck|Lucerne|Lugano|Lund|Lusaka|Lviv|Lyon|Madison|Madrid|" +
  "Magdeburg|Mainz|Malaga|Malmo|Managua|Manaus|Manchester|Manhattan|Manila|Mannheim|Maputo|" +
  "Marrakesh|Marseille|Medellin|Melbourne|Memphis|Mexico City|Miami|Milan|Milton Keynes|Milwaukee|" +
  "Minneapolis|Minsk|Montevideo|Montpellier|Montreal|Moscow|Mumbai|Munich|Munster|Murcia|Muscat|" +
  "Nagoya|Nairobi|Nanjing|Nantes|Naples|Nashville|New Delhi|New Orleans|New York|New York City|NYC|" +
  "Newark|Newcastle|Nice|Nicosia|Nijmegen|Norwich|Nottingham|Novosibirsk|Nuremberg|Oakland|Odense|" +
  "Odesa|Odessa|Oklahoma City|Omaha|Oporto|Orlando|Osaka|Oslo|Ostrava|Ottawa|Oulu|Oxford|Padua|" +
  "Palermo|Palma|Palo Alto|Panama City|Paris|Pasadena|Perth|Philadelphia|Phnom Penh|Pisa|" +
  "Pittsburgh|Plovdiv|Plymouth|Podgorica|Portland|Porto|Porto Alegre|Portsmouth|Potsdam|Poznan|" +
  "Prague|Pretoria|Pristina|Providence|Pune|Quebec City|Quito|Rabat|Raleigh|Reading|Recife|Regina|" +
  "Rennes|Reykjavik|Richmond|Riga|Rio de Janeiro|Riyadh|Rochester|Rome|Rostock|Rotterdam|" +
  "Saarbrucken|Sacramento|Saint Petersburg|St. Petersburg|Saigon|Salt Lake City|Salvador|Salzburg|" +
  "San Antonio|San Diego|San Francisco|San Jose|San Juan|San Sebastian|Santa Barbara|Santa Fe|" +
  "Santiago|Santo Domingo|Sao Paulo|Sapporo|Sarajevo|Savannah|Seattle|Sendai|Seoul|Seville|" +
  "Shanghai|Sheffield|Shenzhen|Skopje|Sofia|Southampton|Split|St. Gallen|St. Louis|Stavanger|" +
  "Stockholm|Strasbourg|Stuttgart|Sydney|Tacoma|Taipei|Tallinn|Tampa|Tampere|Tangier|Tartu|" +
  "Tashkent|Tbilisi|Tehran|Tel Aviv|The Hague|Hague|Thessaloniki|Tijuana|Tirana|Tokyo|Toronto|" +
  "Toulouse|Trento|Trier|Trieste|Tripoli|Tromso|Trondheim|Tucson|Tunis|Turin|Turku|Uppsala|Utrecht|" +
  "Valencia|Valletta|Vancouver|Venice|Verona|Vienna|Vilnius|Warsaw|Washington|Washington DC|" +
  "Waterloo|Wellington|Wiesbaden|Winnipeg|Wolfsburg|Wroclaw|Wuhan|Wuppertal|Wurzburg|Yerevan|" +
  "Yokohama|York|Zagreb|Zaragoza|Zurich";

/** What some of them are called at home, so that "München" and "Munich" are one place. */
const NAMES_AT_HOME: ReadonlyMap<string, string> = new Map(
  (
    "geneve geneva|goteborg gothenburg|koln cologne|kobenhavn copenhagen|lisboa lisbon|" +
    "milano milan|munchen munich|napoli naples|nurnberg nuremberg|roma rome|torino turin|" +
    "venezia venice|warszawa warsaw|wien vienna|praha prague"
  )
    .split("|")
    .map((pair): [string, string] => {
      const [atHome = "", name = ""] = pair.split(" ");
      return [atHome, name];
    }),
);
const AT_HOME = new RegExp(String.raw`\b(?:${[...NAMES_AT_HOME.keys()].join("|")})\b`, "g");

/** Both a city and a country, or a city that carries its region's name: it may stand for either. */
const CITY_STATES = "Hong Kong|Luxembourg|Macau|Monaco|San Marino|Singapore|Quebec";

/** Lower case without accents, so "São Paulo", "Malmö" and "Tromsø" are found. */
export function foldPlace(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ø/g, "o")
    .replace(/ł/g, "l")
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/['’]s$|\./g, "")
    .replace(AT_HOME, (name) => NAMES_AT_HOME.get(name) ?? name)
    .replace(/\s+/g, " ")
    .trim();
}

/** The lists are plain letters: folding each name in full would cost more than all else here. */
const setOf = (names: string): ReadonlySet<string> =>
  new Set(names.toLowerCase().replaceAll(".", "").split("|"));
const REGION_NAMES = setOf(REGIONS);
const CITY_NAMES = setOf(`${CITIES}|${CITY_STATES}`);

export type PlaceKind = "city" | "region";

/** What sort of place a name is; empty when it is not known to be one. */
export function placeKinds(name: string): readonly PlaceKind[] {
  const folded = foldPlace(name).replace(/^the /, "");
  const kinds: PlaceKind[] = [];
  if (CITY_NAMES.has(folded)) kinds.push("city");
  if (REGION_NAMES.has(folded)) kinds.push("region");
  return kinds;
}
