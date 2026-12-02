import { en } from "./en.js";

/** The full message tree, shape-defined by the English source catalog. */
export type Messages = typeof en;

type DeepPartial<T> = {
    [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

type Stringify<T> = {
    [K in keyof T]: T[K] extends string ? string : Stringify<T[K]>;
};

/** A translated catalog: any subset of the source keys, every leaf widened to string. */
export type LocaleMessages = DeepPartial<Stringify<Messages>>;

type Flatten<T, Prefix extends string = ""> = {
    [K in keyof T & string]: T[K] extends string
        ? `${Prefix}${K}`
        : Flatten<T[K], `${Prefix}${K}.`>;
}[keyof T & string];

export type TranslationKey = Flatten<Messages>;

type PluralBaseOf<K> = K extends `${infer Base}.other` ? Base : never;

export type PluralKey = PluralBaseOf<TranslationKey>;

export type InterpolationParams = Record<string, string | number>;
