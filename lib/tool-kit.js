/**
 * Shared plumbing for the SQL tool definitions: description enforcement, text
 * rendering and the registration wrapper. Keeping it here lets each tool module
 * register itself without importing the whole toolbox.
 *
 * @module @qeggs-dev/dsh-sql/lib/tool-kit
 */

const MAX_DESCRIPTION_LENGTH = 500

/** The required `description` parameter every SQL tool carries. */
export const DESCRIPTION_PARAMETER = {
  type: 'string',
  description:
    'One line for the transcript row: the instance/target followed by why this call is needed. It is echoed in the result too.',
}

/** The instance parameter shared by every instance-bound tool. */
export const INSTANCE_PARAMETER = {
  type: 'string',
  description: 'Instance id returned by sql_lifespan_control with op "open" or "create".',
}

/** One text block for a tool result. */
export function text(value) {
  return [{ type: 'text', text: value }]
}

/** The trimmed description, or an empty string. */
export function summaryText(args) {
  return typeof args?.description === 'string' ? args.description.trim() : ''
}

/** Enforce the required `description` argument. */
export function assertSummary(args) {
  const value = args?.description
  const required = 'description is required: one line naming the instance and why.'
  if (value === undefined || value === null) throw new Error(required)
  if (typeof value !== 'string') throw new Error('description must be a string.')
  if (value.trim() === '') throw new Error(required)
  if (value.trim().length > MAX_DESCRIPTION_LENGTH) {
    throw new Error('description must be at most ' + MAX_DESCRIPTION_LENGTH + ' characters.')
  }
}

/** Append `reason: <description>` to the last text block. */
export function appendSummary(blocks, summary) {
  if (summary === '' || !Array.isArray(blocks)) return blocks
  const copy = blocks.map((block) => ({ ...block }))
  for (let index = copy.length - 1; index >= 0; index -= 1) {
    if (copy[index].type === 'text' && typeof copy[index].text === 'string') {
      copy[index].text = copy[index].text + '\nreason: ' + summary
      return copy
    }
  }
  copy.push({ type: 'text', text: 'reason: ' + summary })
  return copy
}

/**
 * Build the registration function for one plugin context: it enforces
 * `description` and appends it to the rendered blocks.
 *
 * @param {object} ctx - plugin context.
 * @returns {(definition: object) => unknown} register one tool definition.
 */
export function createRegistrar(ctx) {
  return (definition) => {
    const execute = definition.execute
    const render = definition.output.render
    const wrapped = {
      ...definition,
      async execute(args, exec) {
        assertSummary(args)
        return execute(args, exec)
      },
      output: {
        ...definition.output,
        render: (args, value) => appendSummary(render(args, value), summaryText(args)),
      },
    }
    return ctx.effect(() => ctx.tools.register(wrapped))
  }
}
