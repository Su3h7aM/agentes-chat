import { BoundedMap } from "./bounded-map";

/** Building an `Intl` formatter is the costly part of formatting: one per locale and options is kept and reused. */
const dates = new BoundedMap<string, Intl.DateTimeFormat>(64);
const numbers = new BoundedMap<string, Intl.NumberFormat>(16);

export function dateFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ""}\0${JSON.stringify(options)}`;
  let format = dates.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options);
    dates.set(key, format);
  }
  return format;
}

export function numberFormatter(locale: string | undefined): Intl.NumberFormat {
  const key = locale ?? "";
  let format = numbers.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale);
    numbers.set(key, format);
  }
  return format;
}
