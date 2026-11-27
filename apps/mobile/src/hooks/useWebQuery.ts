import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseQueryOptions,
} from "@tanstack/react-query";

import { useAuth } from "../auth/AuthProvider";

type AuthedRequest = ReturnType<typeof useAuth>["authedRequest"];

/** GET `path` as the signed-in user; a `null` path keeps the query disabled. */
export function useWebQuery<T>(
  key: readonly unknown[],
  path: string | null,
  { enabled = true, ...options }: Omit<UseQueryOptions<T, Error>, "queryKey" | "queryFn" | "enabled"> & {
    enabled?: boolean;
  } = {},
) {
  const { authedRequest } = useAuth();
  return useQuery<T, Error>({
    queryKey: key,
    queryFn: async () => {
      if (path === null) throw new Error("This request has no path.");
      return await authedRequest<T>(path);
    },
    enabled: path !== null && enabled,
    ...options,
  });
}

export function useWebMutation<TData, TVariables>(
  mutation: (variables: TVariables, request: AuthedRequest) => Promise<TData>,
  options: UseMutationOptions<TData, Error, TVariables> & {
    invalidateQueryKeys?: ReadonlyArray<readonly unknown[]>;
  } = {},
) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();
  const { invalidateQueryKeys = [], onSuccess, ...mutationOptions } = options;
  return useMutation<TData, Error, TVariables>({
    mutationFn: async (variables) => await mutation(variables, authedRequest),
    ...mutationOptions,
    onSuccess: async (...args) => {
      await Promise.all(invalidateQueryKeys.map(async (queryKey) => {
        await queryClient.invalidateQueries({ queryKey });
      }));
      await onSuccess?.(...args);
    },
  });
}
