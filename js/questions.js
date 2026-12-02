// Each prompt lists its accepted answers in four rarity tiers:
// copper (common), silver, gold, relic (rarest).
// Entries are comma separated; spellings of the same answer are joined with "|".
// The first spelling is the one shown to players.

const PROMPTS = [
  {
    id: 'moons',
    q: 'Name a moon in our solar system',
    t: [
      'moon|the moon|luna',
      'titan,europa,io,ganymede,phobos',
      'callisto,deimos,enceladus,triton,charon',
      'miranda,oberon,titania,umbriel,ariel,rhea,iapetus,dione,tethys,mimas,hyperion,phoebe,nereid,proteus,amalthea,himalia,thebe,metis,pandora,prometheus,janus,epimetheus,puck,nix,hydra,dysnomia',
    ],
  },
  {
    id: 'south-america',
    q: 'Name a country in South America',
    t: [
      'brazil,argentina',
      'colombia,peru,chile,venezuela',
      'ecuador,bolivia,uruguay,paraguay',
      'guyana,suriname',
    ],
  },
  {
    id: 'elements',
    q: 'Name an element on the periodic table',
    t: [
      'oxygen,hydrogen,carbon,gold,iron,helium,nitrogen',
      'silver,copper,sodium,calcium,lead,neon,uranium,zinc,aluminium|aluminum,potassium,chlorine,mercury,platinum,tin,lithium,sulfur|sulphur,magnesium,silicon,plutonium,titanium',
      'argon,nickel,cobalt,iodine,fluorine,phosphorus,radon,krypton,xenon,chromium,boron,tungsten,radium,manganese,arsenic,bromine,barium,beryllium,caesium|cesium',
      'yttrium,hafnium,rhenium,osmium,iridium,gallium,germanium,selenium,rubidium,strontium,zirconium,niobium,molybdenum,technetium,ruthenium,rhodium,palladium,cadmium,indium,antimony,tellurium,lanthanum,cerium,neodymium,europium,gadolinium,thulium,lutetium,tantalum,thallium,bismuth,polonium,astatine,francium,actinium,thorium,protactinium,neptunium,americium,curium,einsteinium,fermium,nobelium,scandium,vanadium,praseodymium,promethium,samarium,terbium,dysprosium,holmium,erbium,ytterbium,berkelium,californium,mendelevium,lawrencium,rutherfordium,dubnium,seaborgium,bohrium,hassium,meitnerium,darmstadtium,roentgenium,copernicium,nihonium,flerovium,moscovium,livermorium,tennessine,oganesson',
    ],
  },
  {
    id: 'bones',
    q: 'Name a bone in the human body',
    t: [
      'skull,femur,rib,spine',
      'tibia,fibula,humerus,pelvis,jawbone|jaw|mandible,collarbone|clavicle,kneecap|patella,sternum|breastbone,vertebra|vertebrae',
      'radius,ulna,shoulder blade|scapula,tailbone|coccyx,sacrum,phalanges|phalanx,metacarpal,metatarsal,maxilla',
      'stapes|stirrup,incus|anvil,malleus|hammer,hyoid,scaphoid,lunate,triquetrum,pisiform,trapezium,trapezoid,capitate,hamate,talus,heel bone|calcaneus,navicular,cuboid,cuneiform,ethmoid,sphenoid,vomer,cheekbone|zygomatic,lacrimal,palatine,occipital,parietal,temporal,frontal,ilium,ischium,pubis',
    ],
  },
  {
    id: 'shakespeare',
    q: 'Name a play by William Shakespeare',
    t: [
      'romeo and juliet,hamlet,macbeth',
      "othello,king lear,a midsummer night's dream|midsummer nights dream,the tempest,julius caesar,twelfth night,much ado about nothing,the merchant of venice",
      "as you like it,the taming of the shrew,richard iii|richard the third|richard 3,antony and cleopatra,henry v|henry the fifth|henry 5,the winter's tale,coriolanus,titus andronicus,measure for measure,the comedy of errors,all's well that ends well",
      "timon of athens,pericles,cymbeline,troilus and cressida,love's labour's lost|loves labors lost,the two gentlemen of verona,the merry wives of windsor,king john,henry viii|henry the eighth|henry 8,richard ii|richard the second|richard 2,henry vi|henry the sixth|henry 6,henry iv|henry the fourth|henry 4,the two noble kinsmen",
    ],
  },
  {
    id: 'instruments',
    q: 'Name a musical instrument',
    t: [
      'guitar,piano,drums|drum,violin',
      'flute,trumpet,saxophone|sax,cello,clarinet,harp,ukulele,bass|bass guitar',
      'trombone,oboe,banjo,harmonica,accordion,xylophone,tuba,french horn|horn,viola,harpsichord,mandolin,bagpipes,tambourine,organ,triangle,keyboard,recorder,synthesizer|synth',
      'bassoon,sitar,didgeridoo,theremin,glockenspiel,lute,oud,bouzouki,balalaika,marimba,kalimba,celesta,hurdy-gurdy,zither,koto,shamisen,erhu,tabla,cajon,ocarina,piccolo,contrabassoon,sousaphone,euphonium,cor anglais|english horn,dulcimer,steelpan|steel drum,timpani,vibraphone,harmonium,bandoneon,kora,guzheng,pipa,mbira',
    ],
  },
  {
    id: 'dogs',
    q: 'Name a dog breed',
    t: [
      'labrador|lab|labrador retriever,golden retriever,german shepherd,poodle,bulldog,chihuahua',
      'beagle,pug,husky|siberian husky,dachshund,rottweiler,boxer,border collie,pomeranian,shih tzu,great dane,doberman',
      'corgi,dalmatian,greyhound,yorkshire terrier|yorkie,french bulldog,cocker spaniel,maltese,saint bernard|st bernard,akita,shiba inu,pit bull|pitbull,schnauzer,bichon frise,bernese mountain dog,samoyed,whippet,mastiff,newfoundland,australian shepherd',
      'basenji,xoloitzcuintli,komondor,puli,borzoi,saluki,vizsla,weimaraner,leonberger,lagotto romagnolo,otterhound,affenpinscher,bergamasco,kuvasz,briard,papillon,schipperke,keeshond,sloughi,azawakh,mudi,lowchen,chinook,catahoula,pharaoh hound,ibizan hound,norwegian lundehund,peruvian inca orchid,bedlington terrier,dandie dinmont terrier',
    ],
  },
  {
    id: 'greek-gods',
    q: 'Name a Greek god or goddess',
    t: [
      'zeus,poseidon,hades,athena',
      'aphrodite,apollo,ares,hera,hermes,artemis',
      'dionysus,demeter,hephaestus,hestia,persephone,eros,nike,gaia,kronos|cronus',
      'hecate,nemesis,nyx,hypnos,thanatos,eos,helios,selene,iris,hebe,pan,tyche,morpheus,eris,asclepius,uranus,rhea,themis,mnemosyne,hyperion,triton,aeolus,boreas,zephyrus,erebus,chaos,tartarus,harmonia',
    ],
  },
  {
    id: 'fruit',
    q: 'Name a fruit',
    t: [
      'apple,banana,orange,strawberry,grape,mango,watermelon',
      'pineapple,cherry,peach,pear,lemon,blueberry,kiwi,raspberry,plum,coconut,lime',
      'papaya,pomegranate,apricot,fig,grapefruit,avocado,cranberry,blackberry,melon,nectarine,cantaloupe,passion fruit,tomato,date,tangerine,mandarin,guava,lychee,dragon fruit',
      'durian,rambutan,mangosteen,jackfruit,persimmon,quince,kumquat,starfruit|carambola,soursop,longan,loquat,feijoa,tamarind,gooseberry,elderberry,mulberry,cherimoya,salak,jabuticaba,pawpaw,medlar,yuzu,physalis,sapodilla,ackee,breadfruit,horned melon|kiwano,ugli fruit,huckleberry,lingonberry,cloudberry,boysenberry',
    ],
  },
  {
    id: 'europe-capitals',
    q: 'Name a capital city in Europe',
    t: [
      'london,paris,berlin,rome,madrid',
      'amsterdam,vienna,athens,dublin,lisbon,brussels,prague,moscow,stockholm,oslo,copenhagen',
      'warsaw,budapest,helsinki,bern,kyiv|kiev,bucharest,belgrade,reykjavik,zagreb,sofia,bratislava,ljubljana,tallinn,riga,vilnius',
      'valletta,vaduz,andorra la vella,san marino,monaco,luxembourg,podgorica,skopje,tirana,sarajevo,chisinau,minsk,nicosia,vatican city,pristina,tbilisi,yerevan,baku',
    ],
  },
  {
    id: 'ocean-animals',
    q: 'Name an animal that lives in the ocean',
    t: [
      'shark,whale,dolphin,octopus,jellyfish',
      'seal,crab,sea turtle|turtle,starfish|sea star,squid,lobster,orca|killer whale,stingray,clownfish,seahorse|sea horse',
      'walrus,manatee,sea urchin,eel,swordfish,barracuda,narwhal,tuna,shrimp,oyster,coral,sea anemone|anemone,sea lion,sea otter|otter,pufferfish,manta ray,blue whale,hammerhead',
      'nudibranch,sea cucumber,cuttlefish,nautilus,dugong,anglerfish,oarfish,sunfish|mola mola,blobfish,krill,barnacle,coelacanth,beluga,vaquita,sea pen,siphonophore,gulper eel,frogfish,sea spider,isopod,lamprey,hagfish,remora,triggerfish,wrasse,grouper,sea slug,sea butterfly',
    ],
  },
  {
    id: 'disney',
    q: 'Name a Walt Disney Animation Studios film',
    t: [
      'frozen,the lion king,aladdin,cinderella,moana',
      'beauty and the beast,the little mermaid,snow white and the seven dwarfs|snow white,tangled,mulan,encanto,zootopia,bambi,pinocchio,dumbo',
      'sleeping beauty,peter pan,lilo and stitch|lilo & stitch,tarzan,pocahontas,hercules,the jungle book,big hero 6,wreck-it ralph,alice in wonderland,the princess and the frog,101 dalmatians|one hundred and one dalmatians,raya and the last dragon,wish',
      "the black cauldron,the great mouse detective,oliver and company|oliver & company,the rescuers,the fox and the hound,the aristocats,robin hood,treasure planet,atlantis the lost empire|atlantis,home on the range,chicken little,bolt,meet the robinsons,the emperor's new groove,brother bear,dinosaur,the sword in the stone,fantasia,the hunchback of notre dame,lady and the tramp,strange world,saludos amigos,the three caballeros,make mine music,melody time,the many adventures of winnie the pooh",
    ],
  },
  {
    id: 'colours',
    q: 'Name a colour',
    t: [
      'red,blue,green,yellow,purple,orange,pink,black,white',
      'brown,grey|gray,violet,gold,silver,turquoise,navy,maroon,beige,teal,cyan,magenta',
      'indigo,lavender,crimson,scarlet,burgundy,ivory,olive,coral,lilac,peach,tan,khaki,mint,amber,aqua,emerald,charcoal,cream',
      'vermilion,cerulean,chartreuse,mauve,puce,taupe,ochre,sienna,umber,periwinkle,fuchsia,cobalt,sepia,celadon,viridian,carmine,saffron,aubergine,ecru,gamboge,heliotrope,zaffre,aureolin,coquelicot,glaucous,xanadu',
    ],
  },
  {
    id: 'ball-sports',
    q: 'Name a sport played with a ball',
    t: [
      'football|soccer,basketball,tennis,baseball,golf,volleyball',
      'cricket,rugby,american football,hockey|field hockey,table tennis|ping pong,bowling,handball,softball,squash,pool|billiards|snooker',
      'water polo,lacrosse,dodgeball,polo,netball,racquetball,croquet,kickball,rounders,futsal,beach volleyball,petanque|boules,bocce',
      'sepak takraw,jai alai|pelota,hurling,gaelic football,korfball,pickleball,padel,bandy,shinty,goalball,tchoukball,cuju,calcio storico,fives,real tennis,pesapallo,wallyball',
    ],
  },
  {
    id: 'painters',
    q: 'Name a famous painter',
    t: [
      'pablo picasso|picasso,vincent van gogh|van gogh,leonardo da vinci|da vinci|leonardo,claude monet|monet,michelangelo|michelangelo buonarroti',
      'rembrandt|rembrandt van rijn,salvador dali|dali,frida kahlo|kahlo,andy warhol|warhol,raphael|raffaello sanzio,henri matisse|matisse,paul cezanne|cezanne,renoir|pierre-auguste renoir,edgar degas|degas,botticelli|sandro botticelli,johannes vermeer|vermeer',
      'gustav klimt|klimt,edvard munch|munch,jackson pollock|pollock,mark rothko|rothko,rene magritte|magritte,francisco goya|goya,caravaggio|michelangelo merisi da caravaggio,titian|tiziano vecellio,turner|j m w turner|joseph mallord william turner|william turner,john constable|constable,edward hopper|hopper,georgia okeeffe|okeeffe,paul gauguin|gauguin,wassily kandinsky|kandinsky,edouard manet|manet,basquiat|jean-michel basquiat,hokusai|katsushika hokusai,velazquez|diego velazquez,el greco|domenikos theotokopoulos,rubens|peter paul rubens,hieronymus bosch|bosch,georges seurat|seurat,marc chagall|chagall,piet mondrian|mondrian',
      'artemisia gentileschi|gentileschi,hilma af klint,egon schiele|schiele,caspar david friedrich|friedrich,bruegel|brueghel|pieter bruegel|pieter bruegel the elder,albrecht durer|durer,jan van eyck|van eyck,ingres|jean-auguste-dominique ingres,eugene delacroix|delacroix,gericault|theodore gericault,gustave courbet|courbet,millet|jean-francois millet,toulouse-lautrec|henri de toulouse-lautrec,amedeo modigliani|modigliani,berthe morisot|morisot,mary cassatt|cassatt,camille pissarro|pissarro,alfred sisley|sisley,pierre bonnard|bonnard,kirchner|ernst ludwig kirchner,kazimir malevich|malevich,henri rousseau|rousseau,whistler|james mcneill whistler|james abbott mcneill whistler,john singer sargent|sargent,andrew wyeth|wyeth,norman rockwell|rockwell,david hockney|hockney,francis bacon,lucian freud,yayoi kusama|kusama,hiroshige|utagawa hiroshige,joaquin sorolla|sorolla,ilya repin|repin,aivazovsky|ivan aivazovsky,zurbaran|francisco de zurbaran,murillo|bartolome esteban murillo,tintoretto|jacopo tintoretto,giotto|giotto di bondone,fra angelico,mantegna|andrea mantegna,holbein|hans holbein|hans holbein the younger,canaletto|giovanni antonio canal,fragonard|jean-honore fragonard,watteau|antoine watteau,william blake,waterhouse|john william waterhouse,rossetti|dante gabriel rossetti,millais|john everett millais',
    ],
  },
  {
    id: 'africa',
    q: 'Name a country in Africa',
    t: [
      'egypt,south africa,nigeria,kenya,morocco',
      'ethiopia,ghana,algeria,tunisia,madagascar,somalia,sudan,libya,uganda,tanzania,zimbabwe',
      "senegal,cameroon,angola,mozambique,namibia,botswana,zambia,rwanda,republic of the congo|congo,democratic republic of the congo|drc|dr congo,ivory coast|cote d'ivoire,mali,niger,chad,mauritania",
      'eswatini|swaziland,lesotho,djibouti,eritrea,comoros,seychelles,mauritius,cape verde|cabo verde,sao tome and principe,equatorial guinea,gabon,guinea,guinea-bissau,sierra leone,liberia,togo,benin,burkina faso,gambia|the gambia,burundi,malawi,south sudan,central african republic',
    ],
  },
  {
    id: 'vegetables',
    q: 'Name a vegetable',
    t: [
      'carrot,potato,broccoli,onion,lettuce,cucumber',
      'spinach,cabbage,pea|peas,corn|sweetcorn,bell pepper|pepper,cauliflower,celery,garlic,mushroom,pumpkin,sweet potato,green bean|green beans',
      'asparagus,courgette|zucchini,aubergine|eggplant,kale,beetroot|beet,radish,leek,artichoke,brussels sprout|brussels sprouts,squash,turnip,parsnip,okra',
      'kohlrabi,celeriac,swede|rutabaga,jicama,salsify,bok choy|pak choi,chard|swiss chard,endive,fennel,watercress,rocket|arugula,daikon,taro,yam,cassava,burdock,romanesco,jerusalem artichoke|sunchoke,fiddlehead,samphire,mangetout|snow pea,collard greens,mustard greens,radicchio,shallot,scallion|spring onion,broccolini,lotus root,water chestnut,bamboo shoot,chayote',
    ],
  },
  {
    id: 'constellations',
    q: 'Name a constellation',
    t: [
      'orion,ursa major,ursa minor',
      'cassiopeia,scorpius|scorpio,leo,taurus,gemini,cygnus,pegasus,andromeda',
      'aries,cancer,virgo,libra,sagittarius,capricornus|capricorn,aquarius,pisces,draco,perseus,lyra,aquila,hercules,centaurus,crux|southern cross',
      'cepheus,bootes,corona borealis,ophiuchus,auriga,canis major,canis minor,monoceros,eridanus,hydra,corvus,crater,sextans,lepus,columba,pyxis,vela,carina,puppis,fornax,sculptor,phoenix,grus,tucana,pavo,indus,octans,chamaeleon,musca,triangulum,lacerta,vulpecula,sagitta,delphinus,equuleus,camelopardalis,lynx,leo minor,coma berenices,serpens,scutum,norma,ara,circinus,horologium,reticulum,dorado,volans,mensa,pictor,caelum,telescopium,microscopium,antlia,apus,hydrus,piscis austrinus,corona australis,triangulum australe,lupus,cetus,canes venatici',
    ],
  },
  {
    id: 'us-states',
    q: 'Name a US state',
    t: [
      'california,texas,florida,new york',
      'washington,hawaii,alaska,nevada,arizona,colorado,ohio,georgia,illinois,michigan,massachusetts',
      'oregon,utah,virginia,north carolina,south carolina,pennsylvania,new jersey,tennessee,louisiana,kentucky,minnesota,wisconsin,missouri,indiana,alabama,maryland',
      'delaware,rhode island,vermont,new hampshire,maine,wyoming,montana,idaho,north dakota,south dakota,nebraska,kansas,oklahoma,arkansas,iowa,mississippi,west virginia,connecticut,new mexico',
    ],
  },
  {
    id: 'dinosaurs',
    q: 'Name a dinosaur',
    t: [
      't rex|tyrannosaurus|tyrannosaurus rex|trex,triceratops,velociraptor|raptor,stegosaurus',
      'brachiosaurus,spinosaurus,ankylosaurus,diplodocus,allosaurus,brontosaurus,iguanodon',
      'parasaurolophus,pachycephalosaurus,dilophosaurus,carnotaurus,gallimimus,argentinosaurus,apatosaurus,giganotosaurus,deinonychus,compsognathus,therizinosaurus',
      'microraptor,oviraptor,archaeopteryx,baryonyx,utahraptor,edmontosaurus,maiasaura,styracosaurus,kentrosaurus,amargasaurus,mamenchisaurus,protoceratops,herrerasaurus,coelophysis,plateosaurus,sauropelta,nodosaurus,irritator,suchomimus,ceratosaurus,megalosaurus,troodon,yutyrannus,mapusaurus,dreadnoughtus,patagotitan,sinosauropteryx,psittacosaurus,corythosaurus,lambeosaurus,minmi,nasutoceratops,borealopelta,citipati,deinocheirus,eoraptor,majungasaurus,rugops,ouranosaurus',
    ],
  },
  {
    id: 'languages',
    q: 'Name a language spoken today',
    t: [
      'english,spanish,french,mandarin|chinese,german,arabic',
      'japanese,portuguese,russian,italian,hindi,korean',
      'dutch,turkish,greek,swedish,polish,bengali,urdu,vietnamese,thai,persian|farsi,hebrew,swahili,cantonese,indonesian,tagalog|filipino,punjabi,norwegian,danish,finnish',
      'welsh,irish|irish gaelic,scottish gaelic,basque,icelandic,maltese,catalan,galician,breton,amharic,yoruba,igbo,hausa,zulu,xhosa,quechua,guarani,navajo,inuktitut,tamil,telugu,kannada,malayalam,marathi,gujarati,sinhala,nepali,khmer,lao,burmese,mongolian,kazakh,uzbek,georgian,armenian,albanian,estonian,latvian,lithuanian,hungarian,romanian,bulgarian,serbian,croatian,slovak,slovenian,czech,ukrainian,belarusian,yiddish,hawaiian,maori,samoan,tongan,fijian,malagasy,somali,tigrinya,kurdish,pashto,tibetan,uyghur',
    ],
  },
  {
    id: 'organs',
    q: 'Name an organ in the human body',
    t: [
      'heart,brain,lung|lungs,liver,stomach,skin',
      'kidney|kidneys,intestine|intestines|small intestine|large intestine|bowel,bladder,pancreas,eye|eyes',
      'spleen,gallbladder,appendix,thyroid,oesophagus|esophagus,colon,uterus|womb,prostate,tongue',
      'thymus,pituitary gland|pituitary,pineal gland|pineal,adrenal gland|adrenal|adrenals,hypothalamus,duodenum,larynx,pharynx,trachea|windpipe,ovary|ovaries,testis|testes|testicle|testicles,caecum|cecum,rectum,diaphragm,tonsil|tonsils,adenoids,parathyroid,mesentery,cochlea,epiglottis',
    ],
  },
  {
    id: 'australia-mammals',
    q: 'Name a mammal that lives in Australia',
    t: [
      'kangaroo,koala,wombat,platypus',
      'dingo,tasmanian devil,wallaby,echidna',
      'quokka,possum,sugar glider,bandicoot,numbat,bilby,quoll,flying fox|fruit bat',
      'potoroo,bettong,pademelon,cuscus,antechinus,dunnart,phascogale,kowari,mulgara,ningaui,planigale,wallaroo,euro,tree kangaroo,marsupial mole,rock wallaby,dugong,australian sea lion,hopping mouse,rakali|water rat,greater glider,feathertail glider,honey possum,kultarr',
    ],
  },
  {
    id: 'gemstones',
    q: 'Name a gemstone',
    t: [
      'diamond,ruby,emerald,sapphire',
      'amethyst,pearl,opal,topaz,jade',
      'garnet,aquamarine,turquoise,onyx,peridot,citrine,amber,quartz,jasper,lapis lazuli,moonstone,tourmaline,obsidian',
      'tanzanite,alexandrite,spinel,zircon,morganite,kunzite,tsavorite,chrysoberyl,iolite,labradorite,malachite,rhodochrosite,sunstone,chalcedony,carnelian,agate,bloodstone,beryl,heliodor,larimar,sugilite,benitoite,painite,taaffeite,grandidierite,jeremejevite,musgravite,red beryl|bixbite,demantoid,sphene|titanite,fluorite,apatite,howlite,charoite,seraphinite,ammolite,kyanite',
    ],
  },
  {
    id: 'olympic-cities',
    q: 'Name a city that has hosted the Summer Olympics',
    t: [
      'london,paris,beijing,tokyo,los angeles|la,rio de janeiro|rio',
      'sydney,athens,barcelona,atlanta,moscow,berlin,seoul,mexico city',
      'montreal,munich,rome,amsterdam,stockholm,helsinki,melbourne',
      'st louis|saint louis,antwerp',
    ],
  },
  {
    id: 'cheese',
    q: 'Name a type of cheese',
    t: [
      'cheddar,mozzarella,brie,parmesan,swiss',
      'gouda,feta,camembert,blue cheese|blue,edam,ricotta,cream cheese,cottage cheese,provolone,monterey jack|jack,halloumi',
      'gruyere,emmental|emmentaler,roquefort,gorgonzola,stilton,manchego,mascarpone,pecorino,colby,paneer,burrata,havarti,wensleydale,red leicester,asiago,fontina',
      'taleggio,comte,raclette,reblochon,epoisses,munster,limburger,jarlsberg,leerdammer,port salut,caciocavallo,scamorza,stracchino,grana padano,queso fresco,cotija,oaxaca,chevre|goat cheese,double gloucester,lancashire,caerphilly,cheshire,tomme,morbier,beaufort,saint-nectaire,vacherin,appenzeller,tete de moine,mimolette,cabrales,idiazabal,mahon,kasseri,kefalotyri,graviera,anari,mizithra,brunost|gjetost,sbrinz,quark,labneh,boursin,saint agur,cambozola,danablu,roncal',
    ],
  },
  {
    id: 'musicals',
    q: 'Name a stage musical',
    t: [
      'hamilton,cats,the lion king,wicked,les miserables|les mis,the phantom of the opera|phantom of the opera',
      'mamma mia,chicago,grease,rent,hairspray,mary poppins,matilda,frozen,the sound of music,west side story,cabaret,annie,oliver,evita',
      'dear evan hansen,the book of mormon,jersey boys,kinky boots,hadestown,six,moulin rouge,avenue q,aladdin,beauty and the beast,fiddler on the roof,my fair lady,the king and i,oklahoma,south pacific,guys and dolls,hello dolly,miss saigon,jesus christ superstar,joseph and the amazing technicolor dreamcoat|joseph',
      "sweeney todd,into the woods,sunday in the park with george,company,follies,a chorus line,pippin,godspell,spring awakening,next to normal,come from away,waitress,the color purple,in the heights,dreamgirls,little shop of horrors,the producers,spamalot,urinetown,fun home,the band's visit,once,newsies,anything goes,kiss me kate,carousel,show boat,42nd street,sunset boulevard,the rocky horror show,hair,blood brothers,starlight express,chess,aspects of love,heathers,be more chill,mean girls,school of rock,legally blonde,tick tick boom,ragtime,the last five years,parade,assassins,passion,la cage aux folles,man of la mancha,camelot,brigadoon,the music man,funny girl,gypsy,sweet charity,mame,bye bye birdie,grand hotel",
    ],
  },
  {
    id: 'rhymes-cat',
    q: 'Name a word that rhymes with "cat"',
    t: [
      'hat,bat,rat,mat,sat,fat,that',
      'pat,flat,chat,splat,vat,brat,spat,gnat,tat',
      'acrobat,diplomat,format,habitat,thermostat,aristocrat,combat,democrat,doormat,laundromat,wombat,bureaucrat,autocrat,copycat,nonfat',
      'ziggurat,technocrat,cravat,plutocrat,rheostat,photostat,tomcat,polecat,bobcat,wildcat,muskrat,chitchat,dingbat,meritocrat',
    ],
  },
];
