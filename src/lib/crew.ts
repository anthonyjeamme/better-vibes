/** Une conversation d'agent autonome, à son identifiant — la même règle que
 *  `is_member` dans `crew.rs`. */
export const isCrew = (id: string) => /^a[0-9a-z]{9,12}$/.test(id);
