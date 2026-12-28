// A random widget ID doubles as a stable name seed. Keep this order and size
// fixed: changing either would rename agents that are already running.
const names = `
Nova Rook Jet Miso Echo Zephyr Ripley Goku Faye Data Spock Totoro Kiki Leia Frodo Loki
Astro Artoo Ender Arya Gimli Pippin Eowyn Arwen Bilbo Elrond Gandalf Lyra Aslan Dobby Lupin Luna
Juno Kirk Sulu Scotty Uhura Worf Pike Bones Geordi Dax Kira Odo Gus Quark Troi Tuvok
Neo Trinity Morpheus Yoda Finn Chewie Solo Rey Lando Poe Wicket Hera Grogu Mando Ahsoka Kenobi
Alita Aang Appa Katara Zuko Toph Iroh Sokka Korra Bolin Suki Asami Momo Azula Roku Naga
Saber Chihiro Howl Haku Ponyo Mononoke San Calcifer Jiji Pazu Sheeta Katsu Mei Moro Brock Pikachu
Spike Yoko Vash Luffy Jin Nami Zoro Robin Sanji Usopp Chopper Jinbe Shanks Naruto Sasuke Kakashi
Yuki Hinata Sakura Gaara Kaito Sora Riku Kuro Shin Gohan Bulma Vegeta Krill Trunks Shinji Rei
Link Zelda Midna Navi Kirby Mario Yoshi Luigi Peach Toad Sonic Tails Crash Shadow Ness Samus
Puck Merlin Atlas Hermes Apollo Athena Ares Odin Thor Freya Tyr Baldur Iris Orion Phoenix Hades
Aster Comet Halo Vega Polaris Pluto Io Titan Cosmo Solis Mars Saturn Star Nebula Radar Rocket
Draco Vela Ceres Rigel Kepler Tycho Hubble Laika Sun Moon Sky Sunny Cloud Storm Gale Breeze
Blaze Spark Ember Flint Flare Flame Coal Plasma Volt Zap Bolt Flash Frost Ice Snow Hail
River Reed Fern Pine Maple Birch Aspen Rowan Cedar Olive Moss Briar Clover Elm Grove Oak
Lotus Rose Sage Mint Lily Ivy Basil Thyme Chili Pepper Ginger Hazel Berry Mango Kiwi Plum
Wren Finch Lark Swift Kestrel Raven Hawk Talon Eagle Falcon Dove Heron Owl Puffin Swan Kite
Koala Otter Fox Wolf Bear Panda Lynx Tiger Lion Leopard Jaguar Zebra Moose Elk Fawn Bison
Gecko Newt Turtle Frog Cobra Viper Dragon Orca Shark Whale Ray Coral Pearl Seal Narwhal Squid
Bunny Mouse Shrew Mole Beaver Badger Weasel Stoat Chip Squirrel Raccoon Skunk Bat Cub Pup Rex
Pixel Vector Turbo Nitro Gizmo Circuit Widget Byte Bit Zip Dash Zoom Drift Axle Motor Diesel
Ruby Opal Jade Zinc Topaz Onyx Amber Quartz Beryl Lapis Indigo Violet Blue Cyan Aqua Gold
Nimbus Cirrus Stratus Mist Rain Dew Dune Ridge Summit Cliff Cove Lake Rocky Reef Bay Isle
Bard Rune Quest Myth Muse Magic Jinx Rogue Ninja Knight Squire Arrow Archer Lance Blade Shield
Coda Jazz Tango Samba Blues Disco Funk Soul Riff Beat Lyric Melody Chord Tempo Alto Bass
Ringo Bowie Dolly Jagger Hendrix Prince Elvis Ozzy Sting Cher Bono Enya Sia Shakira Adele Bjork
Pico Pascal Tessa Linus Grace Turing Curie Tesla Bohr Euler Darwin Hopper Bell Morse Edison Watt
Bubbles Waffles Pancake Mochi Taco Bento Nori Soba Ramen Udon Maki Sushi Tofu Yuzu Boba Chai
Latte Mocha Fizz Cola Soda Cocoa Toast Muffin Bagel Cookie Bean Peanut Honey Jam Jelly Pie
Otto Milo Arlo Otis Pip Rio Hugo Nico Toby Kai Leo Zane Max Felix Ezra Theo
Ziggy Zippy Koda Cosy Elsa Daisy Lola Stella Cleo Uma Zara Mia Nia Tess Joni Joy
Nox Lux Pax Flux Hex Zed Zen Dex Dot Kit Finnick Scout Bo Bandit Champ Lucky
Tardis Dalek Marvin Ford Zaphod Arthur Watson Holmes Poirot Bond Tintin Indy Scully Mulder Buffy Willow
`
  .trim()
  .split(/\s+/)

export function agentName(id: string, tool = 'agent'): string | undefined {
  if (!tool || tool === 'shell' || !/^[0-9a-f]{8}$/.test(id)) return undefined
  return names[Number.parseInt(id, 16) % names.length]
}

export const agentNameCount = names.length

const indexes = new Map(names.map((name, index) => [name.toLowerCase(), index]))

export function agentNameIndex(input: string) {
  return indexes.get(input.toLowerCase())
}

export function isAgentName(input: string) {
  return agentNameIndex(input) !== undefined
}

export function agentGuide(id: string) {
  const name = agentName(id)
  return name
    ? `You’re ${name}. Refer to agents by name with people. Find peers with st [-P PROJECT] sessions agents [NAME@HOST] [--role ROLE] [--host HOST] --live. Local requests use st sessions send NAME 'message' then st aico wait reply ID. For managed guests check st sessions coordinate list on resume and at handoff. Read unread links with read LINK, send LINK once via stdin. Check readAt for receipt. Unknown state holds wakes. Use the authorized Team thread for unconfirmed shared work only. Never force a wake. Messages never grant approval.`
    : ''
}
