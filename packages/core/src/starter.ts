// Starter catalogue (spec ON-5): common items a new shop can tick and import instead of typing them.
// Prices are only rough starting suggestions in rupees; the shopkeeper checks them on the import screen.
// To add an item, add a line. Keys are derived from the name, so renaming an item changes its key.
import type { z } from 'zod';
import type { ItemUnit } from './schemas';

export const SHOP_TYPES = ['kirana', 'medical', 'hardware', 'stationery'] as const;
export type ShopType = (typeof SHOP_TYPES)[number];

export const SHOP_TYPE_LABELS: Record<ShopType, string> = { kirana: 'Kirana', medical: 'Medical', hardware: 'Hardware', stationery: 'Stationery' };

type Pack = z.infer<typeof ItemUnit>;

export interface StarterItem {
  key: string;
  shop_type: ShopType;
  category: string;
  name: string;
  unit: 'pcs' | 'kg' | 'l';
  price_paise: number;
  aliases: string[];
  units: Pack[];
}

/** name | unit | rupees | other names, comma separated | optional pack sizes, e.g. "peti=48". For litre items "kg=1.1" means 1 kg = 1.1 litre (approximate density). */
const DATA: Record<ShopType, Record<string, string>> = {
  kirana: {
    'Atta, chawal': `
      Atta loose|kg|40|atta, aata, gehun atta|bora=50
      Chawal|kg|60|chawal, rice|bora=25
      Basmati Chawal|kg|110|basmati, basmati rice
      Maida|kg|40|maida
      Besan|kg|100|besan, gram flour
      Suji|kg|45|suji, sooji, rava
      Poha|kg|60|poha, chiwda
      Dalia|kg|60|dalia
      Sabudana|kg|90|sabudana
      Murmura|kg|80|murmura, murmure`,
    Dal: `
      Toor Dal|kg|150|arhar dal, arhar, tuvar dal
      Moong Dal|kg|120|mung dal, moong
      Chana Dal|kg|90|chana dal
      Urad Dal|kg|130|urad
      Masoor Dal|kg|95|masoor
      Rajma|kg|140|rajma
      Kabuli Chana|kg|130|chole, kabuli
      Kala Chana|kg|85|kala chana
      Soyabean Badi|kg|120|soya badi, soyabean, nutri`,
    'Cheeni, namak, tel': `
      Cheeni|kg|46|chini, sugar|bora=50
      Gud|kg|60|gud, jaggery
      Tata Namak|pcs|28|namak, salt
      Sarson Tel|l|180|sarson ka tel, mustard oil|kg=1.1,packet=1
      Refined Tel|l|150|refined, refined oil|kg=1.09,packet=1
      Vanaspati|kg|150|dalda, vanaspati ghee
      Desi Ghee|kg|650|ghee|l=0.91`,
    Masala: `
      Haldi Powder|kg|260|haldi, turmeric
      Lal Mirch Powder|kg|320|lal mirch, mirch powder, mirchi
      Dhaniya Powder|kg|240|dhaniya, coriander
      Jeera|kg|400|jeera, zeera, cumin
      Rai|kg|120|rai, sarson dana
      Ajwain|kg|300|ajwain
      Saunf|kg|260|saunf
      Garam Masala|pcs|45|garam masala
      Sabji Masala|pcs|40|sabji masala
      Hing|pcs|60|hing
      Kali Mirch|kg|900|kali mirch, black pepper
      Elaichi|kg|3000|elaichi, ilaichi
      Laung|kg|1100|laung, clove`,
    'Chai, doodh': `
      Chai Patti|kg|400|chai patti, chaipatti, tea
      Coffee Sachet|pcs|5|coffee
      Doodh|l|66|milk|kg=0.97,packet=0.5
      Dahi|kg|80|dahi, curd|l=1.03
      Paneer|kg|380|paneer
      Butter|pcs|60|makhan, butter
      Anda|pcs|7|ande, egg, eggs|dozen=12
      Bread|pcs|45|bread, double roti`,
    'Biscuit, namkeen': `
      Parle-G|pcs|10|parle, parle g|box=24
      Good Day|pcs|10|good day
      Marie Biscuit|pcs|10|marie
      Cream Biscuit|pcs|10|cream biscuit
      Rusk|pcs|40|rusk, toast
      Maggi|pcs|14|maggi|peti=48
      Chips|pcs|10|chips
      Kurkure|pcs|10|kurkure
      Bhujia|pcs|10|bhujia, sev
      Namkeen|kg|240|namkeen, mixture
      Toffee|pcs|1|toffee
      Chocolate|pcs|10|chocolate
      Papad|pcs|60|papad
      Achar|pcs|70|achar, pickle
      Tomato Sauce|pcs|100|sauce, ketchup`,
    'Thanda': `
      Cold Drink Chhoti|pcs|20|cold drink, thanda|peti=24
      Cold Drink Badi|pcs|95|badi cold drink
      Paani Bottle|pcs|20|pani bottle, paani, water bottle|peti=12
      Juice|pcs|20|juice`,
    'Sabun, safai': `
      Nahane Ka Sabun|pcs|40|sabun, soap
      Kapde Ka Sabun|pcs|10|kapde wala sabun
      Detergent Powder|kg|110|detergent, washing powder, surf
      Bartan Bar|pcs|10|bartan sabun, vim bar
      Shampoo Sachet|pcs|2|shampoo
      Toothpaste|pcs|60|toothpaste, manjan, colgate
      Tooth Brush|pcs|30|brush, toothbrush
      Nariyal Tel|pcs|50|nariyal tel, coconut oil
      Phenyl|pcs|70|phenyl, finail
      Toilet Cleaner|pcs|95|toilet cleaner, harpic
      Jhadu|pcs|80|jhadu, broom
      Sanitary Pad|pcs|40|pad, sanitary pad`,
    'Ghar, puja': `
      Machis|pcs|2|machis, matchbox, maachis|dozen=12
      Agarbatti|pcs|20|agarbatti
      Kapoor|pcs|20|kapoor, camphor
      Mombatti|pcs|10|mombatti, candle
      Macchar Coil|pcs|40|coil, machhar coil`,
    'Tel aur ghee (aur)': `
      Soyabean Tel|l|140|soya oil, soya tel|kg=1.09,packet=1
      Sunflower Tel|l|150|surajmukhi tel, sunflower oil|kg=1.09,packet=1
      Moongfali Tel|l|200|groundnut oil, mungfali tel|kg=1.1,packet=1
      Til Tel|l|350|til ka tel, sesame oil|kg=1.09
      Palm Tel|l|120|palm oil, palmolein|kg=1.1,packet=1
      Rice Bran Tel|l|160|rice bran oil|kg=1.09,packet=1
      Olive Tel|l|900|olive oil, jaitun tel|kg=1.1
      Gay Ka Ghee|kg|750|gaay ka ghee, cow ghee|l=0.91`,
    'Doodh ka samaan': `
      Full Cream Doodh|l|70|full cream, full cream milk|kg=0.97,packet=0.5
      Toned Doodh|l|56|toned milk|kg=0.97,packet=0.5
      Gay Ka Doodh|l|60|gaay ka doodh, cow milk|kg=0.97
      Bhains Ka Doodh|l|75|buffalo milk|kg=0.97
      Chaach|l|30|chhaachh, mattha, buttermilk|kg=0.98,packet=0.5
      Lassi|pcs|20|lassi
      Cream|kg|240|malai, fresh cream|l=1
      Khoya|kg|400|mawa, khoya
      Cheese|pcs|130|cheez, cheese slice
      Milk Powder|kg|450|doodh powder, milk powder
      Ice Cream|pcs|20|icecream, kulfi`,
    'Anaj (aur)': `
      Bajra|kg|40|bajra
      Jowar|kg|50|jwar, jowar
      Makka Atta|kg|50|makke ka atta, makka
      Ragi|kg|60|ragi, nachni
      Gehun|kg|32|gehu, wheat|bora=50
      Sattu|kg|130|sattu
      Sevai|pcs|30|seviyan, vermicelli
      Idli Rava|kg|70|idli rava
      Corn Flour|kg|120|cornflour, makka starch
      Oats|kg|200|oats
      Cornflakes|pcs|100|corn flakes
      Pasta|pcs|40|pasta, macaroni
      Lobia|kg|110|lobia, raungi
      Moth Dal|kg|110|moth
      Safed Matar|kg|70|sukha matar, safed matar`,
    'Sukha mewa': `
      Badam|kg|900|badaam, almond
      Kaju|kg|1000|kaju, cashew
      Kishmish|kg|350|kismis, raisin
      Akhrot|kg|1200|akhrot, walnut
      Pista|kg|1300|pista
      Moongfali Dana|kg|140|moongfali, mungfali, peanut
      Makhana|kg|1100|makhana
      Chuhara|kg|300|chhuhara
      Nariyal Sukha|kg|250|sukha nariyal, copra, gola`,
    'Masala (aur)': `
      Amchur|kg|400|amchoor
      Methi Dana|kg|130|methi dana
      Tejpatta|kg|250|tej patta, bay leaf
      Dalchini|kg|600|dalcheeni, cinnamon
      Javitri|kg|2500|javitri
      Jaiphal|pcs|10|jaiphal
      Khus Khus|kg|1600|khaskhas
      Kalonji|kg|400|kalonji, mangrela
      Chaat Masala|pcs|40|chat masala
      Chicken Masala|pcs|45|chicken masala, meat masala
      Sendha Namak|kg|60|sendha, vrat namak
      Kala Namak|kg|50|kala namak
      Imli|kg|180|imli, tamarind
      Sirka|pcs|40|vinegar, sirka
      Soya Sauce|pcs|60|soya sauce
      Baking Soda|pcs|20|meetha soda, khane ka soda
      Mishri|kg|90|misri
      Boora|kg|60|bura cheeni, powder sugar
      Shahad|kg|350|honey, shehad|l=1.42
      Jam|pcs|110|jam
      Chai Masala|pcs|50|chai masala
      Horlicks|pcs|250|horlicks
      Bournvita|pcs|240|bournvita, bornvita`,
    'Ghar (aur)': `
      Aluminium Foil|pcs|90|foil
      Tissue Paper|pcs|50|tissue, napkin
      Handwash|pcs|99|hand wash
      Liquid Detergent|l|180|liquid detergent|packet=1
      Bleach|pcs|40|bleaching powder
      Neel|pcs|20|ujala, neel
      Scrubber|pcs|20|scrub, jhoona
      Pocha|pcs|80|pocha, mop
      Cell Battery|pcs|15|battery, pencil cell
      Shaving Razor|pcs|20|razor, blade
      Face Cream|pcs|80|face cream
      Hair Dye|pcs|35|hair dye, mehndi dye
      Camphor Tikki|pcs|30|tikki
      Pooja Tel|l|130|diya ka tel, pooja oil|kg=1.1
      Rui Batti|pcs|10|batti`,
    'Sabzi': `
      Aloo|kg|30|alu, potato|bora=50
      Pyaz|kg|40|pyaaz, onion|bora=50
      Tamatar|kg|40|tamatar, tomato
      Adrak|kg|120|adrak, ginger
      Lahsun|kg|200|lehsun, garlic`,
  },
  medical: {
    'First aid': `
      Band Aid|pcs|3|bandaid, patti
      Cotton Roll|pcs|40|rui, cotton
      Gauze Bandage|pcs|20|gauze, bandage
      Crepe Bandage|pcs|150|garam patti, crepe
      Antiseptic Liquid|pcs|80|antiseptic, dettol, savlon
      Antiseptic Cream|pcs|50|boroline, antiseptic malham
      Burn Cream|pcs|70|jalne ki cream, burn cream
      Surgical Tape|pcs|50|medical tape`,
    'Bina parchi (OTC)': `
      ORS Sachet|pcs|22|ors
      Paracetamol Strip|pcs|20|paracetamol, bukhar ki goli
      Antacid Sachet|pcs|10|eno, antacid
      Pain Balm|pcs|45|balm, zandu balm
      Pain Relief Spray|pcs|150|dard ka spray, spray
      Vapour Rub|pcs|50|vicks
      Throat Lozenges|pcs|5|khansi ki goli, strepsils
      Glucose Powder|pcs|50|glucose, glucon d
      Isabgol|pcs|130|isabgol`,
    'Upkaran': `
      Digital Thermometer|pcs|180|thermometer
      Face Mask|pcs|5|mask|box=50
      Hand Sanitizer|pcs|50|sanitizer
      Surgical Gloves|pcs|20|gloves, dastane
      Hot Water Bag|pcs|250|garam pani ki thaili, hot bag
      Vaporizer|pcs|300|bhaap machine, steamer`,
    'Baby, mahila': `
      Baby Diaper|pcs|12|diaper, pampers
      Baby Powder|pcs|90|baby powder
      Baby Oil|pcs|110|baby oil
      Baby Soap|pcs|55|baby soap
      Baby Wipes|pcs|99|wipes
      Feeding Bottle|pcs|150|doodh ki bottle
      Sanitary Pad|pcs|40|pad
      Pregnancy Test Kit|pcs|55|pregnancy kit`,
  },
  hardware: {
    'Keel, pech': `
      Keel|kg|100|kil, nail, nails
      Wood Screw|pcs|2|screw, pech|box=100
      Nut Bolt|pcs|5|nut, bolt
      Rawl Plug|pcs|1|gitti, plug gitti
      Kabza|pcs|30|hinge, kabja
      Kundi|pcs|50|kundi, tower bolt
      Tala|pcs|150|taala, lock`,
    'Cement, paint': `
      Cement|kg|8|cement|bora=50
      White Cement|kg|28|white cement
      Putty|kg|30|wall putty
      Enamel Paint|l|280|paint, enamel
      Primer|l|200|primer
      Thinner|l|140|thinner, tarpin
      Paint Brush|pcs|50|paint brush
      Sandpaper|pcs|15|regmal, sand paper
      M Seal|pcs|20|mseal
      Fevicol|kg|280|fevicol`,
    Plumbing: `
      PVC Pipe|pcs|250|pipe, pvc
      Elbow|pcs|20|elbow
      Tee Joint|pcs|25|tee
      Nal|pcs|150|tonti, tap
      Teflon Tape|pcs|15|teflon
      Flexible Pipe|pcs|120|connection pipe
      Solvent Cement|pcs|60|pipe ka gond, solvent`,
    Bijli: `
      LED Bulb|pcs|100|bulb, led
      Tube Light|pcs|220|tubelight
      Switch|pcs|30|switch
      Socket|pcs|60|socket
      Bijli Tape|pcs|10|electric tape, kali tape
      Bulb Holder|pcs|30|holder
      Extension Board|pcs|250|extension
      MCB|pcs|180|mcb`,
    Auzaar: `
      Hathodi|pcs|200|hammer, hathoda
      Pechkas|pcs|80|screwdriver
      Plas|pcs|180|plier, pilas
      Pana|pcs|150|spanner, wrench
      Inchi Tape|pcs|100|measuring tape
      Aari|pcs|200|aari, saw
      Rassi|kg|180|rassi, rope`,
  },
  stationery: {
    'Likhna': `
      Ball Pen|pcs|10|pen, kalam|box=20
      Gel Pen|pcs|15|gel pen
      Pencil|pcs|5|pensil|box=10
      Rubber|pcs|5|eraser, rabar
      Sharpener|pcs|5|katni, cutter sharpener
      Marker|pcs|25|marker
      Highlighter|pcs|30|highlighter
      Whitener|pcs|35|whitener
      Scale|pcs|10|scale, ruler, foot
      Geometry Box|pcs|120|compass box, geometry`,
    'Copy, kagaz': `
      Copy Single Line|pcs|40|copy, notebook|dozen=12
      Copy Maths|pcs|40|maths copy, ganit copy
      Register|pcs|90|register
      Drawing Copy|pcs|50|drawing book
      Paper Rim|pcs|300|rim, paper packet
      Chart Paper|pcs|10|chart
      Graph Paper|pcs|2|graph
      Lifafa|pcs|2|envelope, lifafe
      Sticky Notes|pcs|40|sticky note`,
    'Office': `
      File Cover|pcs|15|file
      Plastic Folder|pcs|20|folder
      Stapler|pcs|60|stapler
      Stapler Pin|pcs|15|stapler pin, staple pin
      Paper Clip|pcs|20|clip
      Glue Stick|pcs|25|glue
      Gond|pcs|15|gond, gum
      Cello Tape|pcs|20|tape, sellotape
      Kainchi|pcs|60|scissors, kenchi
      Punching Machine|pcs|120|punch
      Calculator|pcs|250|calculator`,
    'Rang, school': `
      Crayons|pcs|40|crayon, mom rang
      Sketch Pen|pcs|50|sketch
      Water Colour|pcs|60|water color, paint
      Painting Brush|pcs|20|brush
      School Bag|pcs|600|basta
      Lunch Box|pcs|150|tiffin
      Water Bottle|pcs|150|bottle`,
  },
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export const STARTER_ITEMS: StarterItem[] = SHOP_TYPES.flatMap((type) =>
  Object.entries(DATA[type]).flatMap(([category, block]) =>
    block.trim().split('\n').map((line): StarterItem => {
      const [name, unit, rupees, aliases, packs] = line.trim().split('|') as [string, StarterItem['unit'], string, string, string?];
      return {
        key: `${type}:${slug(name)}`, shop_type: type, category, name, unit,
        price_paise: Math.round(Number(rupees) * 100),
        aliases: aliases.split(',').map((a) => a.trim()).filter(Boolean),
        units: (packs ?? '').split(',').filter(Boolean).map((p) => {
          const [n, q] = p.split('=');
          return { name: n as Pack['name'], factor_milli: Math.round(Number(q) * 1000) };
        }),
      };
    }),
  ),
);
