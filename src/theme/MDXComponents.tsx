import React from 'react';
import MDXComponents from '@theme-original/MDXComponents';
import LabCard from '@site/src/components/LabCard';
import TerminalOutput from '@site/src/components/TerminalOutput';
import KnowledgeCheck from '@site/src/components/KnowledgeCheck';
import LessonMeta from '@site/src/components/LessonMeta';
import DefenseMatrix from '@site/src/components/DefenseMatrix';
import FlowStepper from '@site/src/components/FlowStepper';
import ArchitectureCanvas from '@site/src/components/ArchitectureCanvas';
import LayerStack from '@site/src/components/LayerStack';
import ComparisonView from '@site/src/components/ComparisonView';
import TimelineViz from '@site/src/components/TimelineViz';
import DiagnosticTree from '@site/src/components/DiagnosticTree';
import ProbeLifecycleViz from '@site/src/components/ProbeLifecycleViz';
import GracefulShutdownViz from '@site/src/components/GracefulShutdownViz';
import TraceWaterfallViz from '@site/src/components/TraceWaterfallViz';
import RolloutViz from '@site/src/components/RolloutViz';
import TopologySpreadViz from '@site/src/components/TopologySpreadViz';
import StorageBindingViz from '@site/src/components/StorageBindingViz';
import StorageClaimFlowViz from '@site/src/components/StorageClaimFlowViz';
import ResourcePressureViz from '@site/src/components/ResourcePressureViz';
import ServiceMonitorViz from '@site/src/components/ServiceMonitorViz';

export default {
  ...MDXComponents,
  table: (props: React.ComponentProps<'table'>) => (
    <div className="apollo-table-wrap">
      <table {...props} />
    </div>
  ),
  LabCard,
  TerminalOutput,
  KnowledgeCheck,
  LessonMeta,
  DefenseMatrix,
  FlowStepper,
  ArchitectureCanvas,
  LayerStack,
  ComparisonView,
  TimelineViz,
  DiagnosticTree,
  ProbeLifecycleViz,
  GracefulShutdownViz,
  TraceWaterfallViz,
  RolloutViz,
  TopologySpreadViz,
  StorageBindingViz,
  StorageClaimFlowViz,
  ResourcePressureViz,
  ServiceMonitorViz,
};
