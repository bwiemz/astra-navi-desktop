import type {
  ChatSessionModelFunction,
  ChatSessionModelFunctions,
  GbnfJsonDefList,
  GbnfJsonSchema,
  GbnfJsonSchemaToType,
} from "node-llama-cpp";

export type { ChatSessionModelFunction, ChatSessionModelFunctions };

/**
 * Zero-dependency stand-in for `node-llama-cpp`'s `defineChatSessionFunction` so importing
 * tool modules never triggers eager `node-llama-cpp` / native llama binary initialization.
 */
export function defineChatSessionFunction<
  const Params extends GbnfJsonSchema<Defs>,
  const Defs extends GbnfJsonDefList<Defs>,
>({
  description,
  params,
  handler,
}: {
  description?: string;
  params?: Readonly<Params> & GbnfJsonSchema<Defs>;
  handler: (params: GbnfJsonSchemaToType<NoInfer<Params>>) => Promise<unknown> | unknown;
}): ChatSessionModelFunction<NoInfer<Params>> {
  return { description, params, handler } as ChatSessionModelFunction<NoInfer<Params>>;
}
