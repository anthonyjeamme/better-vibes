/**
 * Couche d'annotation, injectée dans la page observée.
 *
 * Ce fichier est volontairement **autonome** : pas d'import, pas d'API Tauri,
 * pas de dépendance à la fenêtre parente. Il ne parle que par HTTP, sur la
 * boucle locale. C'est ce qui lui permettra de devenir tel quel le script de
 * contenu d'une extension Chrome ou Firefox — seule l'adresse changera.
 *
 * Trois valeurs sont substituées à l'injection : __BV_ENDPOINT__, __BV_PROJECT__
 * et __BV_TAB__. L'adresse porte un laissez-passer tiré au hasard au démarrage
 * — sans lui le serveur refuse, et c'est ce qui empêche un site quelconque de
 * poster à notre place en balayant la boucle locale.
 *
 * Geste : on maintient Alt, la page passe en désignation, l'élément sous le
 * curseur se souligne. On appuie, on parle, on relâche.
 */
(() => {
  const ENDPOINT = "__BV_ENDPOINT__";
  const PROJECT = "__BV_PROJECT__";
  const TAB = "__BV_TAB__";

  // L'injection a lieu sur chaque document : on ne s'installe qu'une fois.
  if (window.__betterVibes) return;
  window.__betterVibes = true;

  // Éteint par défaut : tant que l'humain n'a pas armé le micro, Alt reste
  // la touche du navigateur. On ne confisque pas un raccourci sans le dire.
  let enabled = false;
  let armed = false;
  let holding = false;
  let target = null;
  let box = null;
  let hint = null;

  const post = (payload) => {
    // Corps en text/plain : requête « simple » au sens CORS, donc pas de
    // pré-vol. Un pré-vol raté rendrait le geste muet sans rien dire.
    //
    // `no-cors` parce qu'on n'a rien à lire : la réponse est vide, et le
    // serveur n'a donc plus à s'ouvrir à toutes les origines pour qu'elle
    // arrive. Ce qui nous autorise à parler ne tient pas à d'où l'on vient,
    // mais au laissez-passer que l'ENDPOINT porte dans son chemin.
    try {
      fetch(ENDPOINT, {
        method: "POST",
        mode: "no-cors",
        body: JSON.stringify({ project: PROJECT, tab: TAB, ...payload }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* la page peut avoir une CSP hostile : on échoue en silence */
    }
  };

  /** Un chemin court et lisible, pas un sélecteur exhaustif. */
  const selectorOf = (el) => {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 4) {
      if (node.id) {
        parts.unshift("#" + node.id);
        break;
      }
      let s = node.tagName.toLowerCase();
      const raw = typeof node.className === "string" ? node.className : "";
      const cls = raw.trim().split(/\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) s += "." + cls.join(".");
      parts.unshift(s);
      node = node.parentElement;
    }
    return parts.join(" > ");
  };

  /** Ce qu'un humain dirait en le montrant du doigt. */
  const labelOf = (el) => {
    const t = (
      el.getAttribute("aria-label") ||
      el.getAttribute("alt") ||
      el.getAttribute("placeholder") ||
      el.innerText ||
      el.textContent ||
      ""
    )
      .trim()
      .replace(/\s+/g, " ");
    return t.length > 70 ? t.slice(0, 70) + "…" : t;
  };

  const chrome = () => {
    if (box) return;
    box = document.createElement("div");
    box.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #b86b6b;" +
      "border-radius:3px;background:rgba(184,107,107,.12);transition:all 60ms;display:none";
    hint = document.createElement("div");
    hint.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;left:50%;bottom:18px;" +
      "transform:translateX(-50%);padding:6px 12px;border-radius:20px;background:rgba(0,0,0,.78);" +
      "color:#cfcfcf;font:12px system-ui,sans-serif;white-space:nowrap;display:none";
    document.documentElement.append(box, hint);
  };

  const paint = (el) => {
    chrome();
    if (!el) {
      box.style.display = "none";
      return;
    }
    const r = el.getBoundingClientRect();
    box.style.display = "block";
    box.style.left = r.left - 2 + "px";
    box.style.top = r.top - 2 + "px";
    box.style.width = r.width + "px";
    box.style.height = r.height + "px";
  };

  const say = (text) => {
    chrome();
    hint.style.display = text ? "block" : "none";
    hint.textContent = text || "";
  };

  const context = (e) => {
    const el = target || document.elementFromPoint(e.clientX, e.clientY);
    const r = el ? el.getBoundingClientRect() : null;
    return {
      url: location.href,
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      // Le défilement du moment : sans lui, un point noté en bas de page se
      // rappellerait plus tard en haut de l'écran.
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      viewport: { w: innerWidth, h: innerHeight },
      element: el
        ? {
            label: labelOf(el),
            selector: selectorOf(el),
            tag: el.tagName.toLowerCase(),
            rect: {
              x: Math.round(r.left),
              y: Math.round(r.top),
              w: Math.round(r.width),
              h: Math.round(r.height),
            },
          }
        : null,
    };
  };

  // --- le témoin d'enregistrement -------------------------------------------
  //
  // Il suit le curseur et **respire au son réel** : c'est le seul moyen de voir
  // qu'un micro muet est muet. Sans niveau reçu, il pulse quand même sur une
  // horloge — un témoin figé se lirait comme une panne.

  let blip = null;
  let ring = null;

  const showBlip = (x, y) => {
    if (!blip) {
      blip = document.createElement("div");
      blip.style.cssText =
        "position:fixed;z-index:2147483647;pointer-events:none;width:0;height:0";
      ring = document.createElement("div");
      ring.style.cssText =
        "position:absolute;left:-19px;top:-19px;width:38px;height:38px;border-radius:50%;" +
        "background:#b86b6b;box-shadow:0 0 0 10px rgba(184,107,107,.20);" +
        "transform:scale(.5);transition:transform 90ms ease-out;" +
        "animation:__bvBreathe 1.2s ease-in-out infinite";
      const style = document.createElement("style");
      style.textContent =
        "@keyframes __bvBreathe{0%,100%{box-shadow:0 0 0 9px rgba(184,107,107,.18)}" +
        "50%{box-shadow:0 0 0 24px rgba(184,107,107,.06)}}";
      blip.append(style, ring);
      document.documentElement.appendChild(blip);
    }
    blip.style.display = "block";
    moveBlip(x, y);
  };

  // Centré sur le curseur : c'est là qu'est l'attention, et le témoin ne
  // masque rien puisqu'il ne reçoit aucun clic.
  const moveBlip = (x, y) => {
    if (!blip) return;
    blip.style.left = x + "px";
    blip.style.top = y + "px";
  };

  const hideBlip = () => {
    if (blip) blip.style.display = "none";
  };

  /** Niveau sonore réel, poussé par l'application pendant l'enregistrement. */
  window.__betterVibesLevel = (v) => {
    if (!ring) return;
    const n = Math.max(0, Math.min(1, Number(v) || 0));
    ring.style.transform = `scale(${0.5 + n * 1.1})`;
  };

  const disarm = () => {
    armed = false;
    target = null;
    document.documentElement.style.cursor = "";
    paint(null);
    hideBlip();
    // On masque les repères pendant l'appui pour la photo. Si le relâchement
    // n'a pas eu lieu — Alt lâché avant le bouton, focus perdu — ils restaient
    // masqués pour toujours. Toute sortie du mode les rétablit.
    if (layer) layer.style.display = "";
    say("");
  };

  // --- les pins : ce qui a déjà été dit, posé sur la page ---------------------
  //
  // Une remarque qu'on ne voit plus n'existe plus. Tant qu'elle est ouverte,
  // elle reste **sur** l'endroit dont elle parle, pas dans une liste ailleurs.

  let pins = [];
  let pinsOn = true;
  let layer = null;

  const anchorOf = (p) => {
    if (p.selector) {
      try {
        const el = document.querySelector(p.selector);
        if (el) {
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, found: true };
        }
      } catch {
        /* sélecteur devenu invalide */
      }
    }
    // Repli : la position dans le document, reconstruite depuis le défilement
    // du moment où c'était noté.
    if (typeof p.x === "number") {
      const sx = p.scroll ? p.scroll.x : 0;
      const sy = p.scroll ? p.scroll.y : 0;
      return { x: p.x + sx - scrollX, y: p.y + sy - scrollY, found: false };
    }
    return null;
  };

  const placePins = () => {
    if (!layer) return;
    for (const dot of layer.children) {
      const p = pins[Number(dot.dataset.i)];
      const a = p && anchorOf(p);
      if (!a) {
        dot.style.display = "none";
        continue;
      }
      dot.style.display = "grid";
      dot.style.left = Math.max(2, a.x - 9) + "px";
      dot.style.top = Math.max(2, a.y - 9) + "px";
      dot.style.opacity = a.found ? "1" : "0.55";
    }
  };

  const renderPins = () => {
    if (!layer) {
      layer = document.createElement("div");
      layer.style.cssText =
        "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
      document.documentElement.appendChild(layer);
    }
    layer.textContent = "";
    if (!pinsOn) return;

    pins.forEach((p, i) => {
      const dot = document.createElement("button");
      dot.dataset.i = String(i);
      dot.title = p.text || "";
      dot.textContent = String(i + 1);
      // La couleur dit l'avancement, à l'endroit même dont la remarque parle.
      const tint =
        p.state === "terminee" || p.state === "a_valider"
          ? "#7fa383"
          : p.state === "en_cours"
            ? "#e0b877"
            : p.state === "echouee" || p.state === "bloquee"
              ? "#b86b6b"
              : "#b8935c";
      dot.style.cssText =
        "position:fixed;pointer-events:auto;display:grid;place-items:center;" +
        "width:18px;height:18px;border-radius:50% 50% 50% 2px;border:1px solid rgba(0,0,0,.5);" +
        `background:${tint};color:#141414;font:600 10px system-ui,sans-serif;` +
        "cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.45);padding:0" +
        (p.state === "en_cours"
          ? ";animation:__bvBreathe 1.2s ease-in-out infinite"
          : "");
      dot.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        post({ phase: "pin", index: i });
      });
      layer.appendChild(dot);
    });
    placePins();
  };

  window.__betterVibesPins = (items, visible) => {
    pins = Array.isArray(items) ? items : [];
    pinsOn = visible !== false;
    renderPins();
  };

  // Tout ce qu'on dessine est en coordonnées de fenêtre : sans recalcul, un
  // simple défilement laisse le cadre et les repères sur place pendant que la
  // page glisse dessous.
  const reflow = () => {
    placePins();
    if (armed && !holding) paint(target);
  };
  addEventListener("scroll", reflow, true);
  addEventListener("resize", reflow);

  /**
   * Retourner sur un endroit capturé plus tôt. Le sélecteur peut ne plus
   * exister — le code a bougé depuis — et c'est une réponse acceptable : on le
   * dit plutôt que de faire semblant d'avoir trouvé.
   */
  window.__betterVibesReveal = (selector) => {
    let el = null;
    try {
      el = selector ? document.querySelector(selector) : null;
    } catch {
      el = null;
    }
    if (!el) {
      say("cet élément n'existe plus sur cette page");
      setTimeout(() => say(""), 2600);
      return false;
    }
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    paint(el);
    box.style.transition = "none";
    setTimeout(() => {
      paint(null);
      box.style.transition = "all 60ms";
    }, 2600);
    return true;
  };

  // Une page fraîchement chargée le signale : c'est ce qui permet de viser un
  // élément après une navigation, sans deviner un délai.
  // Le titre part avec : seule la page connaît son `<title>`, et c'est lui
  // qu'on lit dans l'onglet.
  addEventListener("load", () =>
    post({ phase: "ready", url: location.href, title: document.title })
  );

  // Seul point d'entrée depuis l'application, appelé par `eval`.
  window.__betterVibesArm = (on) => {
    enabled = !!on;
    if (enabled) return;
    if (holding) {
      holding = false;
      post({ phase: "stop" });
    }
    disarm();
  };

  addEventListener(
    "keydown",
    (e) => {
      if (!enabled || e.key !== "Alt" || armed) return;
      armed = true;
      document.documentElement.style.cursor = "crosshair";
      say("maintiens le clic sur un élément et parle");
    },
    true
  );

  addEventListener(
    "keyup",
    (e) => {
      if (e.key !== "Alt") return;
      if (holding) {
        holding = false;
        post({ phase: "stop" });
      }
      disarm();
    },
    true
  );

  // Perdre le focus sans voir le keyup laisserait la page armée pour toujours.
  addEventListener("blur", () => {
    if (holding) {
      holding = false;
      post({ phase: "stop" });
    }
    disarm();
  });

  addEventListener(
    "mousemove",
    (e) => {
      if (!armed) return;
      if (holding) return moveBlip(e.clientX, e.clientY);
      target = document.elementFromPoint(e.clientX, e.clientY);
      paint(target);
    },
    true
  );

  addEventListener(
    "mousedown",
    (e) => {
      if (!armed) return;
      // En désignation, le clic annote — il ne suit pas le lien du dessous.
      e.preventDefault();
      e.stopPropagation();
      holding = true;
      const ctx = context(e);
      // On efface nos propres marques **avant** de demander la photo : ce
      // qu'on veut garder, c'est la page, pas notre outillage posé dessus.
      paint(null);
      say("");
      if (layer) layer.style.display = "none";
      post({ phase: "start", ...ctx });
      // Après la photo, pas avant : le témoin ne doit pas se retrouver dedans.
      setTimeout(() => holding && showBlip(e.clientX, e.clientY), 350);
    },
    true
  );

  addEventListener(
    "mouseup",
    (e) => {
      if (!holding) return;
      e.preventDefault();
      e.stopPropagation();
      holding = false;
      hideBlip();
      if (layer) layer.style.display = "";
      say(armed ? "maintiens le clic sur un élément et parle" : "");
      post({ phase: "stop" });
    },
    true
  );

  // ------------------------------------------------------------------ liens
  //
  // Une webview n'a pas de « nouvel onglet » : le clic molette ne faisait rien,
  // et une cible `_blank` réclamait une fenêtre que personne n'ouvre. Le lien
  // partait donc dans le vide, sans que rien ne le dise.
  //
  // On rend les trois gestes du navigateur, et c'est nous qui posons l'onglet.
  // Même laissez-passer, autre geste : on ne change que le verbe du chemin.
  const OPEN = ENDPOINT.replace("/annotate/", "/open/");

  /** L'adresse d'un lien, si c'en est une qu'on sait ouvrir. */
  const linkOf = (el) => {
    const a = el && el.closest ? el.closest("a[href]") : null;
    // `href` est déjà absolu. On écarte `javascript:`, `mailto:`, `blob:` — un
    // onglet ne saurait qu'en faire, et les ouvrir serait pire que rien.
    return a && /^https?:/i.test(a.href) ? a : null;
  };

  const openTab = (url, focus) => {
    try {
      fetch(OPEN, {
        method: "POST",
        mode: "no-cors",
        body: JSON.stringify({ project: PROJECT, tab: TAB, url, focus }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* CSP hostile : on échoue en silence, comme le reste du fichier */
    }
  };

  // Le défilement automatique de la molette se coupe au `mousedown` : à
  // l'`auxclick` il est déjà parti, et la page se met à glisser sous l'onglet
  // qu'on vient d'ouvrir.
  addEventListener(
    "mousedown",
    (e) => {
      if (e.button === 1 && linkOf(e.target)) e.preventDefault();
    },
    true
  );

  addEventListener(
    "auxclick",
    (e) => {
      if (e.button !== 1) return;
      const a = linkOf(e.target);
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      // En arrière-plan : la molette sert à mettre de côté, pas à partir.
      openTab(a.href, false);
    },
    true
  );

  addEventListener(
    "click",
    (e) => {
      // Alt appartient à l'annotation quand le micro est armé : on ne prend
      // pas un raccourci qui est déjà pris.
      if (e.altKey || holding) return;
      const a = linkOf(e.target);
      if (!a) return;

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        return openTab(a.href, false);
      }

      const target = (a.target || "").toLowerCase();
      if (target === "_blank" || target === "_new") {
        e.preventDefault();
        e.stopPropagation();
        // Au premier plan : c'est là qu'on voulait aller.
        openTab(a.href, true);
      }
    },
    true
  );

  // `window.open` n'avait aucune fenêtre à ouvrir. On pose un onglet à la
  // place. On rend quand même `null` : sans vraie fenêtre il n'y a pas de
  // poignée à donner, et une page qui teste le retour croira à un bloqueur.
  // C'est le seul des trois gestes qu'on ne sait pas rendre entièrement.
  const nativeOpen = window.open;
  window.open = function (url, name, features) {
    try {
      const absolute = url ? new URL(String(url), location.href).href : "";
      if (/^https?:/i.test(absolute)) {
        openTab(absolute, true);
        return null;
      }
    } catch {
      /* adresse illisible : on laisse le comportement d'origine décider */
    }
    return nativeOpen ? nativeOpen.call(window, url, name, features) : null;
  };
})();
