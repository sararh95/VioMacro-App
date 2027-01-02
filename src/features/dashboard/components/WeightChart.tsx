import { Area, AreaChart, CartesianGrid, Tooltip, XAxis, YAxis } from 'recharts';
import { formatDateKey } from '../../../shared/date-utils';
import type { WeightLog } from '../../../services/userService';

interface WeightChartProps {
    data: WeightLog[];
    width: number;
}

export default function WeightChart({ data, width }: WeightChartProps) {
    const weights = data.flatMap(log => log.weight ?? []);
    const low = Math.min(...weights);
    const high = Math.max(...weights);
    // The scale has five numbers with one decimal. A change below 0.4 needs at least one whole unit of room to keep them different.
    const isSmallChange = high > low && high - low < 0.4;

    return (
        <AreaChart data={data} width={width} height={192}>
            <defs>
                <linearGradient id="colorWeight" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#A78BFA" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#A78BFA" stopOpacity={0} />
                </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#333" />
            <XAxis
                dataKey="date"
                tickFormatter={(str) => formatDateKey(str, { month: 'short', day: 'numeric' })}
                stroke="#666"
                fontSize={10}
                tickLine={false}
                axisLine={false}
            />
            <YAxis
                domain={isSmallChange ? [Math.floor(low), Math.ceil(high)] : ['auto', 'auto']}
                stroke="#666"
                fontSize={10}
                tickLine={false}
                axisLine={false}
                tickFormatter={(val) => String(Math.round(val * 10) / 10)}
                width={40}
            />
            <Tooltip
                contentStyle={{ backgroundColor: '#1F1F1F', borderColor: '#333', borderRadius: '8px', color: '#FFF' }}
                itemStyle={{ color: '#FFF' }}
                labelStyle={{ color: '#999', marginBottom: '4px' }}
                labelFormatter={(label) => formatDateKey(String(label), { year: 'numeric', month: 'short', day: 'numeric' })}
            />
            <Area
                type="monotone"
                dataKey="weight"
                stroke="#A78BFA"
                strokeWidth={3}
                fillOpacity={1}
                fill="url(#colorWeight)"
            />
        </AreaChart>
    );
}
