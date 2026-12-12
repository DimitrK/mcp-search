import { z } from 'zod';

// Match Zod 3's URL check and preserve the original string in parsed output.
export function urlString(message = 'Invalid url'): z.ZodString {
  return z.string().refine(value => URL.canParse(value), { message });
}
