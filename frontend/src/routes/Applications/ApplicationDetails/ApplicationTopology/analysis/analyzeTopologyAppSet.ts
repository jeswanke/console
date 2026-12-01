/* Copyright Contributors to the Open Cluster Management project */
import type { TFunction } from 'i18next'
import type { ApplicationSet, AppSetGenerator, Placement, Secret } from '~/resources'
import type { TopologyNode } from '../types'
import { checkOpenshiftGitops } from './checkOpenshiftGitops'
import { analyzeTopologyApplications } from './analyzeTopologyApplications'
import { analyzeTopologyDeployments, DEPLOYMENT_NODE_EXCLUDED_TYPES } from './analyzeTopologyDeployments'
import { analyzeTopologyHealth, createSuggestsHealth } from './analyzeTopologyHealth'
import type { IFilteredConditionError, IResourcesWithStatus, TopologyAlert } from './analyzeTopology'
import { createSuggestsAppset } from './createSuggestsAppset'
import { createSuggestsPlacement, missingPlacementAlert, PLACEMENT_MATCH_LABEL } from './createSuggestsPlacement'
import { extractConditionsErrors, setNodePulseForTypes } from './utils'
import { analyzeTopologyRepository } from './analyzeTopologyRepository'
import { createSuggestsRepository } from './createSuggestsRepository'

const collectReferencedPlacements = (
  generators: AppSetGenerator[] | undefined
): { placementName: string; generatorPath: string }[] => {
  const referenced: { placementName: string; generatorPath: string }[] = []
  const seen = new Set<string>()

  const collectFrom = (items: AppSetGenerator[] | undefined, pathPrefix: string): void => {
    items?.forEach((item, index) => {
      const generatorPath = `${pathPrefix}.${index}`
      const placementName = item.clusterDecisionResource?.labelSelector?.matchLabels?.[PLACEMENT_MATCH_LABEL]
      if (placementName && !seen.has(placementName)) {
        seen.add(placementName)
        referenced.push({ placementName, generatorPath })
      }
      collectFrom(item.matrix?.generators, `${generatorPath}.matrix.generators`)
      collectFrom(item.merge?.generators, `${generatorPath}.merge.generators`)
    })
  }

  collectFrom(generators, 'generators')
  return referenced
}

/**
 * Analyzes ApplicationSet topology nodes for placement and application errors.
 */
export const analyzeTopologyAppSet = async (
  appSet: TopologyNode,
  nodes: TopologyNode[],
  alerts: TopologyAlert[],
  t: TFunction,
  placements: Placement[] = [],
  hubClusterName = '',
  secrets: Secret[] = [],
  isFirstAnalysis = true
): Promise<void> => {
  let placementErrors: IFilteredConditionError[] = []
  let appsetErrors: IFilteredConditionError[] = []
  let appSetAppsErrors: IFilteredConditionError[] = []
  let hasMissingPlacement = false

  /////////////////////////////////////////////
  // Analyzing Placement Policy
  /////////////////////////////////////////////
  const placement = nodes.find((node) => node.type === 'placement')

  if (placement) {
    placementErrors = extractConditionsErrors([placement.placement as IResourcesWithStatus], t)
  } else {
    const referencedPlacements = collectReferencedPlacements(
      (appSet.specs.raw as ApplicationSet | undefined)?.spec?.generators
    )
    const clusterName = hubClusterName || 'local-cluster'

    referencedPlacements.forEach(({ placementName, generatorPath }) => {
      const placementExists = placements.some(
        (candidate) =>
          candidate.metadata?.name === placementName &&
          (!appSet.namespace || candidate.metadata?.namespace === appSet.namespace)
      )
      if (!placementExists) {
        missingPlacementAlert(appSet, placementName, clusterName, generatorPath, alerts, t)
        hasMissingPlacement = true
      }
    })
  }

  const hasPlacementIssues = placementErrors.length > 0 || hasMissingPlacement
  const deploymentNodes = nodes.filter((node) => !DEPLOYMENT_NODE_EXCLUDED_TYPES.has(node.type))

  if (placementErrors.length > 0) {
    placementErrors.forEach((placementError) => {
      createSuggestsPlacement(placement!, placementError, alerts, t)
    })

    if (placement) {
      placement.specs.pulse = 'red'
    }
    setNodePulseForTypes(nodes, ['placementDecision', 'applicationset', 'cluster', 'git', 'chart'], 'none')
  } else if (hasMissingPlacement) {
    setNodePulseForTypes(nodes, ['placementDecision', 'cluster', 'git', 'chart'], 'none')
  }

  /////////////////////////////////////////////
  // Analyzing Repository
  /////////////////////////////////////////////
  const repositories = nodes.filter((node) => node.type === 'git')
  if (isFirstAnalysis) {
    repositories.forEach((repository) => {
      repository.specs.pulse = 'spinner'
    })
  }
  const repositoryResults = await Promise.all(
    repositories.map(async (repository) => ({
      repository,
      errors: await analyzeTopologyRepository(repository, t, secrets),
    }))
  )
  repositoryResults.forEach(({ repository, errors }) => {
    repository.specs.pulse = errors.length ? 'red' : 'green'
  })
  createSuggestsRepository(repositoryResults, alerts, t)
  if (repositoryResults.some(({ errors }) => errors.length > 0)) {
    nodes
      .filter((node) => node.type !== 'git')
      .forEach((node) => {
        node.specs.pulse = 'none'
      })
    return
  }

  /////////////////////////////////////////////
  // Analyzing OpenShift GitOps
  /////////////////////////////////////////////
  let health: ReturnType<typeof analyzeTopologyHealth> | undefined
  let hasGitopsIssues = false
  if (!hasPlacementIssues) {
    health = analyzeTopologyHealth(appSet, deploymentNodes)
    hasGitopsIssues = await checkOpenshiftGitops(appSet, nodes, health, alerts, t)
  }

  /////////////////////////////////////////////
  // Analyzing Application Set Applications
  /////////////////////////////////////////////
  if (!hasPlacementIssues && !hasGitopsIssues && health) {
    appSetAppsErrors = await analyzeTopologyApplications(appSet, deploymentNodes, alerts, t, health)
    if (appSetAppsErrors.length === 0) {
      createSuggestsHealth(appSet, deploymentNodes, health, alerts, t)
    }
  }

  /////////////////////////////////////////////
  // Analyzing Application Set
  /////////////////////////////////////////////
  if (!hasPlacementIssues && !hasGitopsIssues && appSetAppsErrors.length === 0) {
    appsetErrors = extractConditionsErrors([appSet.specs.raw as IResourcesWithStatus], t)

    if (appsetErrors.length > 0) {
      appsetErrors.forEach((appsetError) => {
        createSuggestsAppset(appSet, appsetError, alerts, t)
      })

      appSet.specs.pulse = 'red'
    }
  }

  /////////////////////////////////////////////
  // Analyzing Deployments
  /////////////////////////////////////////////
  analyzeTopologyDeployments(appSet, deploymentNodes, alerts, t)
}
