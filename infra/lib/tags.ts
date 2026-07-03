import { Annotations, Aspects, Tags, type Stack } from 'aws-cdk-lib'
import { CfnResource, type IAspect } from 'aws-cdk-lib'
import type { IConstruct } from 'constructs'

/**
 * FinOps tagging standard (PRD §16.6 #1): project/stack/env on every
 * construct, enforced by an Aspect whose violation fails synth — the tags
 * synth test asserts both application and enforcement.
 */
export function applyStandardTags(stack: Stack, env: 'prod' | 'ci' = 'prod'): void {
  Tags.of(stack).add('project', 'wandering-os')
  Tags.of(stack).add('stack', stack.stackName)
  Tags.of(stack).add('env', env)
  Aspects.of(stack).add(new RequireTagsAspect())
}

class RequireTagsAspect implements IAspect {
  visit(node: IConstruct): void {
    if (!(node instanceof CfnResource)) return
    const stack = node.stack
    const tags = stack.tags.tagValues()
    for (const required of ['project', 'stack', 'env']) {
      if (!tags[required]) {
        Annotations.of(node).addError(
          `resource is missing the FinOps '${required}' tag — apply applyStandardTags() to its stack (PRD §16.6)`,
        )
      }
    }
  }
}
