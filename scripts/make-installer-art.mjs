/**
 * Les images de l'installeur, dessinées depuis la source.
 *
 * `node scripts/make-installer-art.mjs`
 *
 * NSIS veut deux bitmaps aux dimensions exactes — 150×57 pour le bandeau,
 * 164×314 pour le panneau latéral — en **BMP 24 bits, sans transparence**. Ce
 * sont les seules contraintes, et elles expliquent la forme de ce fichier.
 *
 * **Pourquoi les dessiner plutôt que les déposer.** Deux binaires posés dans le
 * dépôt, c'est deux fichiers que personne ne saura refaire le jour où la marque
 * bouge : on ne saurait plus quelle teinte, quelle marge, quelle échelle. Ici la
 * source est `src/assets/logo.svg` et les couleurs sont celles du thème, écrites
 * une fois. On change le logo, on relance, les deux images suivent.
 *
 * **Et sans aucune dépendance**, parce que le logo le permet : ses deux
 * chemins ne sont que des segments droits, donc un remplissage de polygone
 * suffit. Pas de moteur SVG, pas de décodeur PNG, pas de bibliothèque d'images
 * — soixante lignes de tracé et un en-tête BMP, qui est l'un des formats les
 * plus simples qui existent.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const OUT = join("src-tauri", "installer");

/**
 * Le logo, tel qu'il est dans `src/assets/logo.svg`.
 *
 * Recopié en points plutôt que lu et analysé : un analyseur de chemins SVG pour
 * deux polygones serait plus long que les polygones, et se tromperait sur les
 * courbes qu'il n'aurait jamais à traiter. La contrepartie est écrite ici : si
 * le fichier change de forme, ces tableaux changent avec lui.
 *
 * Repère d'origine : le `viewBox="0 0 40 40"` du fichier.
 */
const BOX = 40;
const MARKS = [
  {
    fill: [0xf1, 0x58, 0xb1],
    points: [
      [17, 35],
      [5, 9],
      [5, 5],
      [13, 5],
      [26, 31],
      [24, 35],
    ],
  },
  {
    fill: [0x62, 0x40, 0x9c],
    points: [
      [37, 5],
      [37, 9],
      [26, 31],
      [21.1504, 21.3018],
      [29, 5],
    ],
  },
];

/** Les teintes du thème sombre, telles quelles. */
const SURFACE = [0x0e, 0x0e, 0x0e]; // --n-950
const DEEP = [0x09, 0x09, 0x09]; // --n-1000
/** L'en-tête de l'assistant est blanc : une image sombre y ferait une tache. */
const HEADER_BG = [0xff, 0xff, 0xff];

/** Une toile en RGB, un octet par canal, de haut en bas. */
function canvas(w, h) {
  return { w, h, px: new Uint8Array(w * h * 3) };
}

/** Un dégradé vertical, du haut vers le bas. */
function wash(c, top, bottom) {
  for (let y = 0; y < c.h; y++) {
    const t = c.h === 1 ? 0 : y / (c.h - 1);
    for (let x = 0; x < c.w; x++) {
      const i = (y * c.w + x) * 3;
      for (let k = 0; k < 3; k++) c.px[i + k] = Math.round(top[k] + (bottom[k] - top[k]) * t);
    }
  }
}

/** Le point est-il dans le polygone ? Lancer de rayon, la méthode de toujours. */
function inside(pts, x, y) {
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/**
 * Le logo, posé à `(ox, oy)` sur `side` pixels de côté.
 *
 * **Suréchantillonné seize fois par pixel.** Le logo est un chevron : ses bords
 * sont des diagonales, et une diagonale sans lissage donne l'escalier qu'on
 * reconnaît au premier coup d'œil sur un installeur bâclé. Quatre par quatre
 * suffisent — au-delà, la différence ne se voit plus.
 */
function stamp(c, ox, oy, side) {
  const STEP = 4;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      for (const mark of MARKS) {
        let hits = 0;
        for (let sy = 0; sy < STEP; sy++) {
          for (let sx = 0; sx < STEP; sx++) {
            const u = ((x + (sx + 0.5) / STEP) / side) * BOX;
            const v = ((y + (sy + 0.5) / STEP) / side) * BOX;
            if (inside(mark.points, u, v)) hits++;
          }
        }
        if (hits === 0) continue;
        const a = hits / (STEP * STEP);
        const px = ox + x;
        const py = oy + y;
        if (px < 0 || py < 0 || px >= c.w || py >= c.h) continue;
        const i = (py * c.w + px) * 3;
        // Sur ce qui est déjà là : les deux chemins se touchent, et le second
        // doit se poser sur le premier sans liseré de fond entre eux.
        for (let k = 0; k < 3; k++) {
          c.px[i + k] = Math.round(c.px[i + k] * (1 - a) + mark.fill[k] * a);
        }
      }
    }
  }
}

/**
 * La toile en BMP 24 bits.
 *
 * Deux pièges du format, et ce sont les seuls : les lignes vont **de bas en
 * haut**, et chacune est complétée à un multiple de quatre octets. Les oublier
 * donne une image retournée ou biseautée — deux symptômes très reconnaissables.
 */
function bmp(c) {
  const stride = Math.ceil((c.w * 3) / 4) * 4;
  const body = stride * c.h;
  const out = Buffer.alloc(54 + body);

  out.write("BM", 0, "ascii");
  out.writeUInt32LE(54 + body, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(c.w, 18);
  out.writeInt32LE(c.h, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(body, 34);

  for (let y = 0; y < c.h; y++) {
    const row = 54 + (c.h - 1 - y) * stride;
    for (let x = 0; x < c.w; x++) {
      const i = (y * c.w + x) * 3;
      // BGR, pas RGB.
      out[row + x * 3] = c.px[i + 2];
      out[row + x * 3 + 1] = c.px[i + 1];
      out[row + x * 3 + 2] = c.px[i];
    }
  }
  return out;
}

mkdirSync(OUT, { recursive: true });

/* Le bandeau, en haut à droite de chaque page.
 *
 * Fond blanc : l'assistant peint son en-tête en blanc et nous n'avons pas la
 * main dessus sans forker tout son gabarit. Une image sombre y ferait un carré
 * rapporté — le contraire de ce qu'on cherche. Le logo seul, aligné à droite
 * comme la zone l'est elle-même. */
const header = canvas(150, 57);
wash(header, HEADER_BG, HEADER_BG);
stamp(header, 150 - 41 - 14, Math.round((57 - 41) / 2), 41);
writeFileSync(join(OUT, "header.bmp"), bmp(header));

/* Le panneau latéral, sur l'accueil et sur la fin.
 *
 * Celui-là est à nous de bord à bord, donc il porte la couleur : le dégradé du
 * thème, et le logo au tiers supérieur plutôt qu'au centre — l'assistant écrit
 * son titre à droite, à mi-hauteur, et deux choses alignées sur la même ligne
 * se disputeraient l'œil. */
const side = canvas(164, 314);
wash(side, SURFACE, DEEP);
stamp(side, Math.round((164 - 84) / 2), 96, 84);
writeFileSync(join(OUT, "sidebar.bmp"), bmp(side));

console.log(`${join(OUT, "header.bmp")}  150×57`);
console.log(`${join(OUT, "sidebar.bmp")}  164×314`);
