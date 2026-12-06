import { transact } from '#generated/ears.ts';
import { repository } from '#generated/repository.ts';

export const memoStamp = {
  write: (text: string) => transact(() => repository.memoCommands.add(text)),
};
