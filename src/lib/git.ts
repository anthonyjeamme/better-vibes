/**
 * Ce que git rend, dans les écrans qui montrent ce qui voyage.
 *
 * Deux formes seulement, et elles étaient écrites deux fois — une dans
 * `PushConfirm`, une dans `PullConfirm`. Les deux lisent la **même** sortie de
 * la même commande côté Rust : le jour où un champ s'y ajoute, une copie
 * l'apprend et l'autre continue de mentir en silence, ce que TypeScript ne
 * peut pas signaler puisque les deux déclarations sont valides chacune de son
 * côté.
 *
 * `Repo` n'est pas ici : il vit dans `CommitConfirm`, qui le produit. Ce
 * fichier ne rassemble que ce qui n'appartient à personne.
 */

/** Un commit, tel que git le nomme. */
export interface Commit {
  hash: string;
  date: string;
  author: string;
  subject: string;
}

/**
 * Un fichier et son volume.
 *
 * Le tronc commun, et rien de plus : ce qui part sait en plus **combien de
 * commits** ont touché chaque fichier, ce qui arrive ne le sait pas. Ce champ
 * reste donc chez celui qui l'a, plutôt que d'être ici en optionnel — un champ
 * facultatif que la moitié des appelants ne remplit jamais oblige tous les
 * autres à se demander lequel ils sont.
 */
export interface FileChange {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}
