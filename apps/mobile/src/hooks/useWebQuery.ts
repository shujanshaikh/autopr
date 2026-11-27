import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { Effect, Schema } from "effect";

import type { WebApiError } from "../api/http";
import { WebApi } from "../api/WebApi";
import { useAppRuntime } from "../runtime";

/** A mutation the form cannot send yet, e.g. no repository chosen. */
export class InvalidInput extends Schema.TaggedError<InvalidInput>()("InvalidInput", {
  message: Schema.String,
}) {}

/** GET `path` as the signed-in user, decoded with `schema`; a `null` path keeps the query disabled. */
export function useWebQuery<S extends Schema.Decoder<unknown>>(
  key: readonly unknown[],
  path: string | null,
  schema: S,
  { enabled = true, ...options }: Omit<UseQueryOptions<S["Type"], WebApiError>, "queryKey" | "queryFn" | "enabled"> & {
    enabled?: boolean;
  } = {},
) {
  const runtime = useAppRuntime();
  return useQuery<S["Type"], WebApiError>({
    queryKey: key,
    queryFn: ({ signal }) => runtime.runPromise(WebApi.use((api) => api.get(path ?? "", schema)), { signal }),
    enabled: path !== null && enabled,
    ...options,
  });
}

/** Runs `mutation` as the signed-in user, then invalidates `invalidateQueryKeys`. */
export function useWebMutation<TData, TVariables = void>(
  mutation: (variables: TVariables) => Effect.Effect<TData, WebApiError | InvalidInput, WebApi>,
  options: UseMutationOptions<TData, WebApiError | InvalidInput, TVariables> & {
    invalidateQueryKeys?: ReadonlyArray<readonly unknown[]>;
  } = {},
) {
  const runtime = useAppRuntime();
  const queryClient = useQueryClient();
  const { invalidateQueryKeys = [], onSuccess, ...mutationOptions } = options;
  return useMutation<TData, WebApiError | InvalidInput, TVariables>({
    mutationFn: (variables) => runtime.runPromise(mutation(variables)),
    ...mutationOptions,
    onSuccess: async (...args) => {
      await Promise.all(invalidateQueryKeys.map(async (queryKey) => {
        await queryClient.invalidateQueries({ queryKey });
      }));
      await onSuccess?.(...args);
    },
  });
}
