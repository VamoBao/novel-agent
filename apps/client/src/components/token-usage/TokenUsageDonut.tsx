import { useEffect, useRef } from "react";
import { PieChart } from "echarts/charts";
import { init, use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";

use([PieChart, SVGRenderer]);

export interface DonutSlice {
  modelName: string;
  totalTokens: number | null;
  color: string;
}

export default function TokenUsageDonut({ slices }: { slices: DonutSlice[] }) {
  const element = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ReturnType<typeof init>>(null);

  useEffect(() => {
    const node = element.current!;
    const chart = init(node, undefined, { renderer: "svg" });
    chartRef.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(node);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    chartRef.current?.setOption({
      animation: false,
      series: [{
        type: "pie",
        radius: ["72%", "92%"],
        label: { show: false },
        silent: true,
        data: slices.filter(({ totalTokens }) => totalTokens && totalTokens > 0).map(({ modelName, totalTokens, color }) => ({
          name: modelName,
          value: totalTokens,
          itemStyle: { color },
        })),
      }],
    });
  }, [slices]);

  return <div className="token-usage-donut" ref={element} aria-hidden />;
}
