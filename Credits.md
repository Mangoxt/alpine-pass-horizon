# Asset Credits & Licenses

All third-party 3D models, PBR textures, HDRI environments, and audio loops used in this project carry permissive open licenses (**CC0 1.0**, **CC BY 4.0**, or **MIT**) from verified public sources. No assets were extracted or ripped from proprietary games.

---

## Vehicles (`public/assets/car/` & `public/assets/opponents/`)

| Asset / Vehicle | Local File | Author / Maintainer | Source URL | License |
| :--- | :--- | :--- | :--- | :--- |
| Ferrari 458 Italia (`ferrari.glb`) | `public/assets/car/sports_car.glb` | vicent091036 | https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/models/gltf/ferrari.glb | CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) |
| Lamborghini Aventador | `public/assets/opponents/aventador.glb` | `moizahmad418` | https://github.com/moizahmad418/aventador-3d-configurator (`src/static/assets/aventador/model.glb`) | MIT |
| BMW M2 Coupe (G87, 2023) | `public/assets/opponents/bmw_m2_coupe.glb` | `jiaxiantao` | https://github.com/jiaxiantao/3d-car-viewing (`public/models/market/sedan-mainstream.glb`) | MIT |
| Khronos Car Concept | `public/assets/opponents/car_concept.glb` | Unity Fan (original CC0 model) & Khronos Group | https://github.com/KhronosGroup/glTF-Sample-Assets (`Models/CarConcept/glTF-Binary/CarConcept.glb`) | CC0 1.0 (Public Domain) |
| Xiaomi SU7 Max (2024) | `public/assets/opponents/xiaomi_su7_max.glb` | `jiaxiantao` | https://github.com/jiaxiantao/3d-car-viewing (`public/models/market/2024_xiaomi_su7_max.glb`) | MIT |
| Procedural Automotive PBR Textures (metallic flake, tire tread/sidewall, brushed alloy, brake rotor, carbon weave) | Generated at runtime in `src/car/carMaterials.ts` | Generated in-project | N/A | CC0 / Project |

---

## Lighting & Sky (`public/assets/lighting/`)

| Asset | Local Path | Author(s) | Source URL | License | Format |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Qwantani Late Afternoon (Pure Sky) | `public/assets/lighting/golden_hour.hdr` | Greg Zaal (Photography), Jarod Guest (Processing) | https://polyhaven.com/a/qwantani_late_afternoon_puresky | CC0 1.0 Universal (Public Domain) | 4K (4096×2048), 32-bit RGBE `.hdr` |

---

## Terrain, Road, Structures, Rocks & Foliage (`public/assets/terrain/`)

All external terrain textures and 3D rock/boulder models are sourced from **Poly Haven** under **CC0 1.0 Universal (Public Domain)**.

| Asset Name | Category | Poly Haven ID | Author(s) | Source URL | License | Local Path |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Asphalt 02 (2K PBR) | Road Asphalt | `asphalt_02` | Rob Tuytel | https://polyhaven.com/a/asphalt_02 | CC0 1.0 | `public/assets/terrain/textures/asphalt/` |
| Concrete Wall 006 (2K PBR) | Bridge Deck, Parapets, Abutments & Tunnel Lining | `concrete_wall_006` | Dario Barresi, Charlotte Baglioni | https://polyhaven.com/a/concrete_wall_006 | CC0 1.0 | `public/assets/terrain/textures/concrete/` |
| Rocky Trail (2K PBR) | Mountain Gravel / Shoulder | `rocky_trail` | Amal Kumar | https://polyhaven.com/a/rocky_trail | CC0 1.0 | `public/assets/terrain/textures/gravel/` |
| Rock Face 03 (2K PBR) | Mountain Cliff Rock | `rock_face_03` | Dario Barresi, Rico Cilliers | https://polyhaven.com/a/rock_face_03 | CC0 1.0 | `public/assets/terrain/textures/rock/` |
| Aerial Grass Rock (2K PBR) | Mountain Grass / Forest Floor | `aerial_grass_rock` | Rob Tuytel | https://polyhaven.com/a/aerial_grass_rock | CC0 1.0 | `public/assets/terrain/textures/grass/` |
| Pine Bark (2K PBR) | Conifer Tree Bark | `pine_bark` | Dimitrios Savva | https://polyhaven.com/a/pine_bark | CC0 1.0 | `public/assets/terrain/textures/bark/` |
| Pine Tree 01 (1K Twig Maps) | Conifer Foliage | `pine_tree_01` | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/pine_tree_01 | CC0 1.0 | `public/assets/terrain/textures/foliage/pine_twig/` |
| Fir Tree 01 (1K Twig Maps) | Conifer Foliage | `fir_tree_01` | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/fir_tree_01 | CC0 1.0 | `public/assets/terrain/textures/foliage/fir_twig/` |
| Fern 02 (1K Maps) | Forest Fern Foliage | `fern_02` | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/fern_02 | CC0 1.0 | `public/assets/terrain/textures/foliage/fern/` |
| Grass Bermuda 01 (1K Maps) | Alpine Grass Tufts | `grass_bermuda_01` | Rico Cilliers | https://polyhaven.com/a/grass_bermuda_01 | CC0 1.0 | `public/assets/terrain/textures/foliage/grass_tuft/` |
| Rock 07 (1K GLTF, meshopt simplified) | Boulder / Cliff Rock 3D | `rock_07` | Jenelle van Heerden | https://polyhaven.com/a/rock_07 | CC0 1.0 | `public/assets/terrain/models/rock_07/` |
| Rock 09 (1K GLTF, meshopt simplified) | Boulder / Cliff Rock 3D | `rock_09` | Jenelle van Heerden | https://polyhaven.com/a/rock_09 | CC0 1.0 | `public/assets/terrain/models/rock_09/` |
| Namaqualand Boulder 03 (1K GLTF, meshopt simplified) | Boulder / Cliff Rock 3D | `namaqualand_boulder_03` | Jenelle van Heerden, Dario Barresi | https://polyhaven.com/a/namaqualand_boulder_03 | CC0 1.0 | `public/assets/terrain/models/namaqualand_boulder_03/` |

---

## Audio (`public/assets/audio/`)

All downloaded audio assets are **CC0** sourced from `@pmndrs/racing-game` (`https://github.com/pmndrs/racing-game`).

| Local File | Original Asset | Author / Source | Source URL | License |
| :--- | :--- | :--- | :--- | :--- |
| `public/assets/audio/engine.mp3` | `engine.mp3` | pmndrs / racing-game contributors | https://github.com/pmndrs/racing-game/blob/main/public/sounds/engine.mp3 | CC0 |
| `public/assets/audio/accelerate.mp3` | `accelerate.mp3` | pmndrs / racing-game contributors | https://github.com/pmndrs/racing-game/blob/main/public/sounds/accelerate.mp3 | CC0 |
| `public/assets/audio/tire-brake.mp3` | `tire-brake.mp3` | pmndrs / racing-game contributors | https://github.com/pmndrs/racing-game/blob/main/public/sounds/tire-brake.mp3 | CC0 |
| `public/assets/audio/crash.mp3` | `crash.mp3` | pmndrs / racing-game contributors | https://github.com/pmndrs/racing-game/blob/main/public/sounds/crash.mp3 | CC0 |

Additional soundscapes (multi-harmonic waveshaped engine layer, gear-shift bark, dirt/grass/rock rolling grit, speed wind rush, suspension thuds, atmospheric pine breeze, and 3D HRTF opponent engines) are synthesized at runtime via the Web Audio API.

---

## Libraries & Decoders

- **Three.js** (`three`, MIT License) — https://threejs.org/
- **Draco 3D Decoder** (`public/draco/`, Apache 2.0 License, bundled from Three.js examples) — https://github.com/google/draco
- **Rapier3D Physics Engine** (`@dimforge/rapier3d-compat`, Apache 2.0 License) — https://rapier.rs/
- **Trystero** (`trystero` / `@trystero-p2p/nostr`, MIT License, serverless WebRTC P2P signaling) — https://github.com/dmotz/trystero
