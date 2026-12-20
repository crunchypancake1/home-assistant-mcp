export type HaFetcher = Pick<Fetcher, "fetch">;

export const globalFetcher: HaFetcher = {
  fetch: (input, init) => fetch(input, init),
};
