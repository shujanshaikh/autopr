import { savedData } from "#/lib/saved-data";

export async function signOutOfDevice(signOut: (options: { returnTo: string }) => Promise<void>) {
  await savedData.forget();
  await signOut({ returnTo: "/" });
}
