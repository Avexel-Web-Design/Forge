"""Baywatch flat-sheet ATC planning. All lengths are inches."""
from copy import copy
from math import ceil
from pathlib import Path

import yaml
from shapely.geometry import Point, Polygon

PROFILE = yaml.safe_load(Path(__file__).with_suffix('.yaml').read_text())
MACHINE = PROFILE['machines'][PROFILE['default_machine']]
CHANGER = MACHINE['tool_changer']
TOOLS = {t['number']: t for t in CHANGER['tools']}
ORDER = [(entry['group'], entry['tool']) for entry in CHANGER['operation_order']]
BY_GROUP = {group: TOOLS[number] for group, number in ORDER}
if (CHANGER['trigger'] != 'M6' or list(BY_GROUP) != ['interior', 'detail', 'holes', 'perimeter']
        or len(ORDER) != 4 or BY_GROUP['interior'] != BY_GROUP['perimeter']
        or [(BY_GROUP[g]['type'], BY_GROUP[g]['diameter']) for g, _ in ORDER] !=
        [('endmill', .25), ('endmill', .125), ('drill', .201), ('endmill', .25)]):
    raise ValueError('Unsupported Baywatch tool table or operation order')


def features(pp):
    """Return features in optimized order, keyed by source entity, not travel order."""
    for hole in pp.holes:
        yield hole['feature'], hole
    for pocket in pp.pockets:
        yield pp.pocket_ids[id(pocket)], pocket
    if pp.perimeter:
        yield 'outer', pp.perimeter


# Tool identities are independent of the team's configurable ATC slot numbers.
CUTTERS = {'main': BY_GROUP['interior'], 'detail': BY_GROUP['detail'], 'drill': BY_GROUP['holes']}
PHASES = ORDER + [('detail_perimeter', CUTTERS['detail']['number'])]


def hole_tool(key, shape):
    if not key.startswith('h'):
        return 'drill'
    # Break equal-distance ties toward the smaller cutter.
    diameter = round(shape['diameter'], 10)
    def distance(name):
        size = CUTTERS[name]['diameter']
        return round(abs(size - diameter), 10), size
    return min(CUTTERS, key=distance)


def suggested_cut(pp, key, shape):
    if key == 'outer':
        return 'contour', 'main'
    if key.startswith('h'):
        # Ignore only floating-point noise from converting metric DXFs.
        diameter = round(shape['diameter'], 10)
        if diameter <= .25:
            return 'hole', hole_tool(key, shape)
        small = shape['diameter'] < CUTTERS['main']['diameter'] * pp.config.min_millable_hole_multiplier
    else:
        inset = Polygon(shape).buffer(-CUTTERS['main']['diameter'] / 2)
        small = inset.is_empty or inset.geom_type != 'Polygon'
    return 'pocket', 'detail' if small else 'main'


def center(key, shape):
    if key.startswith('h'):
        return shape['center']
    centroid = Polygon(shape).centroid
    return centroid.x, centroid.y


def describe_features(pp, minx, miny):
    for key, shape in features(pp):
        operation, tool = suggested_cut(pp, key, shape)
        x, y = center(key, shape)
        yield {'id': key, 'options': ['hole', 'pocket', 'contour', 'none'],
               'suggested': operation, 'suggestedTool': tool, 'holeTool': hole_tool(key, shape),
               'center': [round(x - minx, 5), round(y - miny, 5)]}


def drill_hole(pp, point):
    x, y = point
    lines = [f'G0 Z{pp.retract_height:.4f}', f'G0 X{x:.4f} Y{y:.4f}']
    steps = ceil((pp.material_top - pp.cut_depth) / pp.peck_drill_depth)
    for i in range(1, steps + 1):
        z = max(pp.cut_depth, pp.material_top - i * pp.peck_drill_depth)
        lines.extend([f'G1 Z{z:.4f} F{pp.plunge_rate}', f'G0 Z{pp.retract_height:.4f}'])
    return lines


def phases(pp, plan=None):
    if pp.errors or pp.layer_data:
        return {'errors': pp.errors or ['ATC requires flat 2D geometry']}
    items = dict(features(pp))
    if plan is not None and (not isinstance(plan, dict) or plan.keys() != items.keys()):
        raise ValueError('Toolpath features changed. Reimport the part.')
    main, detail = copy(pp), copy(pp)
    detail.tool_diameter = detail.corner_slowdown_zone = BY_GROUP['detail']['diameter']
    detail.tool_radius = detail.tool_diameter / 2
    detail.min_millable_hole = detail.tool_diameter * pp.config.min_millable_hole_multiplier
    detail.max_slotting_depth *= detail.tool_diameter / main.tool_diameter
    if hasattr(pp, 'machine_settings'):
        settings = pp.machine_settings
        detail.max_slotting_depth = min(detail.max_slotting_depth, settings['detail_step'])
        main.max_slotting_depth = min(main.max_slotting_depth, settings['main_step'])
    result = {group: [] for group, _ in PHASES}
    result['tab_removal'] = []
    for key, shape in items.items():
        choice = plan[key] if plan is not None else {'operation': 'auto'}
        if not isinstance(choice, dict) or choice.get('operation') not in (
                'auto', 'hole', 'pocket', 'contour', 'none', 'skip', 'drill'):
            raise ValueError('Unsupported operation for this feature.')
        op = choice['operation']
        if op in ('none', 'skip'):
            continue
        depth = choice.get('depth')
        if depth is not None and (type(depth) not in (float, int) or not .0001 <= depth <= pp.material_top - .0001):
            raise ValueError('Enter a positive depth below stock thickness or choose Through.')
        suggested, default_tool = suggested_cut(pp, key, shape)
        if op == 'drill':  # Legacy clients requested only matching drill diameters.
            if not key.startswith('h') or abs(shape['diameter'] - CUTTERS['drill']['diameter']) > pp.tolerance:
                raise ValueError('Drill diameter does not match.')
            op = 'hole'
        if op == 'auto' and suggested in ('hole', 'contour'):
            op = suggested
        hole = key.startswith('h')
        if op == 'hole':
            tool = choice.get('tool', hole_tool(key, shape))
        else:
            tool = choice.get('tool', 'detail' if default_tool == 'drill' else default_tool)
        if tool not in ('main', 'detail', 'drill') or (tool == 'drill' and op != 'hole'):
            raise ValueError('The drill is only available for Hole. Choose an endmill.')
        exterior = key == 'outer' and op == 'contour'
        group = {'main': 'interior', 'detail': 'detail', 'drill': 'holes'}[tool]
        if exterior:
            group = 'detail_perimeter' if tool == 'detail' else 'perimeter'
        cut = copy(detail if tool == 'detail' else main)
        if hasattr(pp, 'material_key'):
            prefix = f'{pp.material_key}_{tool}_'
            for field in ('feed_rate', 'plunge_rate', 'ramp_feed_rate'):
                if prefix + field in settings:
                    setattr(cut, field, settings[prefix + field])
        if hole and op != 'hole' and shape['diameter'] < cut.min_millable_hole:
            return {'errors': [f'{shape["diameter"]:.4f}" region requires a smaller cutter or Hole.']}
        cut.holes, cut.pockets, cut.perimeter = [], [], None
        cut._pending_clearance_rapid = True
        cut._deferred_tab_positions = []
        if depth is not None:
            cut.cut_depth = pp.material_top - depth
            cut.tabs_enabled = False
        if op == 'hole':
            point = center(key, shape)
            if not hole and not Polygon(shape).contains(Point(point)):
                raise ValueError('This region’s center falls outside its boundary. Choose another region.')
            lines = drill_hole(cut, point)
        elif exterior:
            cut.perimeter = shape
            lines = cut.generate_part_phases()['perimeter']
        elif op == 'contour':
            ring = cut._tessellate_circle(*shape['center'], shape['diameter'] / 2) if hole else shape
            lines = cut._generate_contour_gcode(ring, 'pocket', -1, False, False)
        elif op == 'pocket':
            lines = (cut._generate_hole_gcode(*shape['center'], shape['diameter'])
                     if hole else cut._generate_pocket_gcode(shape))
        else:
            if hole:
                cut.holes = [dict(shape, needs_peck_drill=False)]
            else:
                cut.pockets = [shape]
            lines = cut._generate_interior_gcode(False)
        if not lines and not pp.errors:
            raise ValueError('Could not generate this feature with the installed tools.')
        result[group].extend(lines)
    result['errors'] = list(pp.errors)
    if not pp.errors and not any(result[group] for group, _ in PHASES):
        raise ValueError('Choose at least one operation for each part.')
    return result


def emit(pp, lines, jobs, emit_phase):
    used = {n for group, n in PHASES if any(job.get(group) for job in jobs)}
    pp.used_tools = {key: pp.tool_slots.get(t['number'], t['number'])
                     for key, t in CUTTERS.items() if t['number'] in used}
    single = len(used) == 1
    lines.extend(['(BAYWATCH 7790 - DRAFT - SIMULATION ONLY)',
                  '(Operations: MULTI-PART JOB - Z0 SPOILBOARD)',
                  f'({pp.material_name} - {pp.material_top:.4f} IN - ATC TIME EXCLUDED)',
                  'M5', 'G20', 'G90', 'G17', 'G94', 'G54'])
    if hasattr(pp, 'work_origin'):
        ox, oy = pp.work_origin
        lines.append(f'(G54 ORIGIN FROM STOCK LOWER LEFT: X{ox:.4f} Y{oy:.4f} IN)')
    active = None
    phases = PHASES
    if getattr(pp, 'tool_order', None):
        priority = [CUTTERS[name]['number'] for name in pp.tool_order]
        # Complete internal work across the sheet before releasing any parts.
        phases = sorted(PHASES, key=lambda phase: (
            phase[0].endswith('perimeter'), priority.index(phase[1])))
    for group, number in phases:
        if not any(job.get(group) for job in jobs):
            continue
        tool = next(key for key, t in CUTTERS.items() if t['number'] == number)
        number = pp.used_tools[tool]
        if number != active:
            if active is not None:
                lines.extend([f'G0 Z{pp._safe_z():.4f}', 'M5'])
            rpm = pp.machine_settings[f'{pp.material_key}_{tool}_spindle_speed']
            if single:
                lines.append(f"(MANUALLY LOAD T{number} - {CUTTERS[tool]['diameter']} IN {CUTTERS[tool]['type'].upper()})")
            else:
                lines.extend([f'M6 T{number}', 'G20', 'G90', 'G17', 'G94', 'G54'])
            lines.extend([f'G0 Z{pp._safe_z():.4f}', f'S{rpm} M3', 'G4 P2'])
            active = number
        emit_phase(group.upper(), group)


def preflight(pp, code, width, height):
    """Check the final inch/G54 sheet program. No machine position is assumed."""
    import re
    import math
    settings = pp.machine_settings
    tools = pp.used_tools
    blocked = []
    pending = []
    single = len(tools) == 1
    if not single and not settings['atc_verified']:
        pending.append('Tool changes are unverified. Use one tool or commission the ATC in Settings.')
    ox, oy = pp.work_origin
    x = y = z = 0.
    xmin = ymin = zmin = zmax = 0.
    xmax, ymax = width, height
    current = next(iter(tools)) if single else None
    peaks = {tool: 0. for tool in tools}
    for raw in code.splitlines():
        line = raw.partition(';')[0].strip()
        if not line or line.startswith('('):
            continue
        cmd = line.split()[0]
        if cmd == 'M6':
            current = next((k for k,n in tools.items() if line == f'M6 T{n}'), None)
            if single or not current:
                blocked.append('Unexpected tool change.')
                break
            continue
        if cmd in ('G20','G90','G17','G94','G54','G4','M5','M30') or re.fullmatch(r'S\d+ M3',line):
            continue
        if not current or cmd not in ('G0','G1','G2','G3'):
            blocked.append('Cannot verify program motion.')
            break
        words = {v[0]:float(v[1:]) for v in line.split()[1:]}
        if not all(math.isfinite(v) for v in words.values()):
            blocked.append('Invalid motion coordinates.')
            break
        nx, ny, nz = words.get('X',x), words.get('Y',y), words.get('Z',z)
        if cmd == 'G0' and (nx,ny) != (x,y) and min(z,nz) <= pp.material_top:
            blocked.append('Rapid XY move at or below the stock surface.')
            break
        peaks[current] = max(peaks[current],nz)
        zmin, zmax = min(zmin,nz), max(zmax,nz)
        # The first Z-only retract has no known machine XY position.
        if 'X' in words or 'Y' in words or cmd in ('G2','G3'):
            points = [(nx,ny)]
            if cmd in ('G2','G3'):
                i,j = words.get('I',0),words.get('J',0)
                cx,cy,r = x+i,y+j,math.hypot(i,j)
                if not r or abs(math.hypot(nx-cx,ny-cy)-r) > .001:
                    blocked.append('Cannot verify arc radius.')
                    break
                # Include cardinal extrema along the sweep, including full helices.
                direction = 1 if cmd == 'G3' else -1
                start = math.atan2(-j,-i)
                sweep = (direction*(math.atan2(ny-cy,nx-cx)-start)) % math.tau
                for a in (0,math.pi/2,math.pi,3*math.pi/2):
                    if (x,y)==(nx,ny) or (direction*(a-start)) % math.tau <= sweep:
                        points.append((cx+r*math.cos(a),cy+r*math.sin(a)))
            radius = CUTTERS[current]['diameter']/2
            for px,py in points:
                xmin, xmax = min(xmin,px+ox-radius),max(xmax,px+ox+radius)
                ymin, ymax = min(ymin,py+oy-radius),max(ymax,py+oy+radius)
        x,y,z = nx,ny,nz
    if zmin < -settings['wasteboard'] - 1e-7:
        blocked.append('Cut exceeds the team wasteboard allowance.')
    if xmax-xmin > settings['travel_x']+1e-7 or ymax-ymin > settings['travel_y']+1e-7:
        blocked.append('Stock and cutter sweep exceed configured XY travel.')
    labels = []
    for key,number in tools.items():
        tool = CUTTERS[key]
        label = f"T{number} · {tool['diameter']}″ {tool['type']}"
        labels.append(label)
        limit = settings[key+'_z']
        if not limit:
            pending.append(f'{label}: enter measured usable Z in Settings.')
        elif peaks[key] > limit + 1e-7:
            blocked.append(f'{label}: retract exceeds {limit}″ usable Z.')
        if not settings[f'{pp.material_key}_{key}_reviewed']:
            pending.append(f'{label}: review {pp.material_name} feeds and speeds in Settings.')
    return dict(blocked=blocked + pending, violations=blocked, tools=labels, manual_tool=next(iter(tools.values())) if single else None,
                z_min=zmin, z_max=zmax,
                margins=[math.ceil(max(0,v-1e-9)*10000)/10000 for v in (-xmin,xmax-width,-ymin,ymax-height)])
