const GLOBAL_PREFIX = ":";

const DEFAULT_CONFIG: ClassNameModuleConfig = {
  keepUnfoundValues: false,
  logUnfoundValues: false,
};

class ClassNameResult {
  constructor(public readonly className: string) {}

  merge(...extras: (string | undefined | null)[]): ClassNameResult {
    return new ClassNameResult(
      [this.className, ...extras].filter(Boolean).join(" "),
    );
  }

  toString(): string {
    return this.className;
  }
}

/**
 * Use CSS modules classname easily.
 *
 * Usage :
 *
 * ```tsx
 *  import styles from './styles.module.css';
 *  const className = getClassName(styles)
 * ```
 *
 * ```tsx
 *  <div {...className('Component', {active: true, type: 'user'})} />
 * ```
 *
 * Merge with an external className (e.g. from props) :
 *
 * ```tsx
 *  <div {...className('Component').merge(classNameInput)} />
 * ```
 */
export const getClassName = (
  styles: Record<string, string>,
  config: Partial<ClassNameModuleConfig> = {},
) => {
  const mergedConfig = { ...DEFAULT_CONFIG, ...config };

  return (...list: ClassNameList) =>
    new ClassNameResult(
      transformList(list)
        .map((item) => bindItem(styles, item, mergedConfig))
        .filter(Boolean)
        .join(" "),
    );
};

export default getClassName;

const bindItem = (
  styles: Record<string, string>,
  item: string,
  config: ClassNameModuleConfig,
) => {
  const { keepUnfoundValues, logUnfoundValues } = config;
  if (item.startsWith(GLOBAL_PREFIX)) return item.slice(GLOBAL_PREFIX.length);

  const styleItem = styles[item];
  if (styleItem) return styleItem;

  if (logUnfoundValues)
    console.warn(`"${item}" is not found in the provided styles.`);

  return keepUnfoundValues ? item : undefined;
};

const transformList = (list: ClassNameList): string[] =>
  list.flatMap((item) => {
    if (typeof item === "string") return item;
    if (item == null) return [];
    if (Array.isArray(item)) return transformList(item);
    return transformObject(item);
  });

const transformObject = (obj: ClassNameObject): string[] =>
  Object.entries(obj).flatMap(([key, value]) => {
    if (value == null) return [];
    return value === true ? key : `${key}-${value}`;
  });

export interface ClassNameModuleConfig {
  keepUnfoundValues: boolean;
  logUnfoundValues: boolean;
}

export interface ClassNameObject {
  [key: string]: boolean | string | null | undefined;
}

type ClassNameItem = string | ClassNameObject | ClassNameList;

export type ClassNameList = (ClassNameItem | undefined | null)[];
